use super::{Error, Result, protocol as api, windows::Game};
use prost::Message as _;
use std::{
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tungstenite::{Message, WebSocket};

pub(super) struct Client<'a> {
    socket: WebSocket<TcpStream>,
    game: Game,
    cancel: &'a AtomicBool,
}

fn check(cancel: &AtomicBool, deadline: Instant) -> Result<()> {
    if cancel.load(Ordering::Acquire) {
        return Err(Error::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(Error::Timeout);
    }
    Ok(())
}

impl<'a> Client<'a> {
    fn connect(build: u32, version: &str, cancel: &'a AtomicBool) -> Result<Self> {
        let local = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
        let addr = TcpListener::bind(local)
            .and_then(|s| s.local_addr())
            .map_err(|_| Error::Launch)?;
        let deadline = Instant::now() + Duration::from_secs(60);
        check(cancel, deadline)?;
        let game = Game::launch(build, version, addr.port())?;
        let socket = loop {
            check(cancel, deadline)?;
            if !game.running() {
                return Err(Error::Launch);
            }
            game.hide();
            if let Ok(stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(20)) {
                if !game.owns(&stream) {
                    return Err(Error::Launch);
                }
                stream.set_nodelay(true).map_err(|_| Error::Launch)?;
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .map_err(|_| Error::Launch)?;
                stream
                    .set_write_timeout(Some(Duration::from_secs(3)))
                    .map_err(|_| Error::Launch)?;
                let config = tungstenite::protocol::WebSocketConfig::default()
                    .max_message_size(Some(16 * 1024 * 1024))
                    .max_frame_size(Some(16 * 1024 * 1024));
                if let Ok((ws, _)) = tungstenite::client::client_with_config(
                    format!("ws://{addr}/sc2api"),
                    stream,
                    Some(config),
                ) {
                    break ws;
                }
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(350)))
            .map_err(|_| Error::Launch)?;
        game.hide();
        let mut client = Self {
            socket,
            game,
            cancel,
        };
        let ping = client
            .exchange(
                api::Request {
                    ping: Some(api::Empty {}),
                    ..Default::default()
                },
                10,
            )?
            .ping
            .ok_or(Error::Launch)?;
        if ping.base_build != build || !ping.data_version.eq_ignore_ascii_case(version) {
            return Err(Error::Version);
        }
        Ok(client)
    }

    pub(super) fn open(
        build: u32,
        version: &str,
        data: Vec<u8>,
        cancel: &'a AtomicBool,
    ) -> Result<Self> {
        let mut client = Self::connect(build, version, cancel)?;
        let start = api::Start {
            replay_data: data,
            observed_player_id: 0,
            disable_fog: true,
            options: api::Options {
                raw: true,
                show_cloaked: true,
                show_burrowed_shadows: true,
            },
        };
        let response = client.exchange(
            api::Request {
                start: Some(start),
                ..Default::default()
            },
            100,
        )?;
        if response.start.is_none_or(|s| s.error != 0) || !matches!(response.status, 4 | 5) {
            return Err(Error::Map);
        }
        client.game.hide();
        Ok(client)
    }

    pub(super) fn catalog(&mut self) -> Result<Option<api::Catalog>> {
        let request = api::Request {
            data: Some(api::DataRequest {
                abilities: true,
                units: true,
                upgrades: true,
            }),
            ..Default::default()
        };
        Ok(self.exchange(request, 20)?.data)
    }

    fn exchange(&mut self, req: api::Request, seconds: u64) -> Result<api::Response> {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        check(self.cancel, deadline)?;
        self.socket
            .send(Message::Binary(req.encode_to_vec().into()))
            .map_err(|_| Error::Stream)?;
        self.receive(deadline)
    }

    fn receive(&mut self, deadline: Instant) -> Result<api::Response> {
        loop {
            check(self.cancel, deadline)?;
            match self.socket.read() {
                Ok(Message::Binary(bytes)) => {
                    return api::Response::decode(bytes).map_err(|_| Error::Stream);
                }
                Ok(Message::Ping(_) | Message::Pong(_)) => continue,
                Err(tungstenite::Error::Io(e))
                    if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    continue;
                }
                _ => return Err(Error::Stream),
            }
        }
    }

    // SC2 accepts multiple outstanding requests and responds in order.
    // Keep a small window of Step/Observation pairs in flight. This avoids
    // waiting for two separate round trips for each game loop.
    pub(super) fn capture(
        &mut self,
        duration: u32,
        mut accept: impl FnMut(api::Frame) -> Result<()>,
    ) -> Result<bool> {
        let step = Message::Binary(
            api::Request {
                step: Some(api::Step { count: 1 }),
                ..Default::default()
            }
            .encode_to_vec()
            .into(),
        );
        let observe = Message::Binary(
            api::Request {
                observation: Some(api::Observe { disable_fog: true }),
                ..Default::default()
            }
            .encode_to_vec()
            .into(),
        );
        self.socket
            .write(observe.clone())
            .map_err(|_| Error::Stream)?;
        let mut queued = 0;
        for tick in 0..=duration {
            let deadline = Instant::now() + Duration::from_secs(20);
            check(self.cancel, deadline)?;
            while queued < duration.min(tick.saturating_add(5)) {
                self.socket.write(step.clone()).map_err(|_| Error::Stream)?;
                self.socket
                    .write(observe.clone())
                    .map_err(|_| Error::Stream)?;
                queued += 1;
            }
            self.socket.flush().map_err(|_| Error::Stream)?;
            if tick > 0 {
                let r = self.receive(deadline)?;
                if r.step.is_none() && r.status != 5 {
                    return Err(Error::Stream);
                }
            }
            let r = self.receive(deadline)?;
            // A player can leave earlier in a team game. Wait until SC2
            // reports Status.ended for the whole replay.
            if let Some(frame) = r
                .observation
                .and_then(|obs| obs.frame)
                .filter(|f| f.tick != u32::MAX)
            {
                if frame.tick != tick {
                    return Err(Error::Mismatch);
                }
                accept(frame)?;
            } else if r.status != 5 {
                return Err(Error::Stream);
            }
            if r.status == 5 {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

impl Drop for Client<'_> {
    fn drop(&mut self) {
        let msg = api::Request {
            quit: Some(api::Empty {}),
            ..Default::default()
        };
        let _ = self
            .socket
            .send(Message::Binary(msg.encode_to_vec().into()));
        let _ = self.socket.close(None);
    }
}
