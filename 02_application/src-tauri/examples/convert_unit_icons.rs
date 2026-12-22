//! Local import only. The desktop app does not load CascLib or decode DDS files.
use image::ImageFormat;
use std::{collections::BTreeSet, env, error::Error, fs, path::Path};

// SC2 ships both block-compressed DXT5 and uncompressed 32-bit BGRA.
fn decode(bytes: &[u8]) -> Result<image::DynamicImage, Box<dyn Error>> {
    if bytes.len() < 128 || &bytes[..4] != b"DDS " {
        return Err("Missing DDS header".into());
    }
    let field = |i: usize| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
    let (width, height) = (field(16), field(12));
    if !(1..=512).contains(&width) || !(1..=512).contains(&height) {
        return Err("Unexpected icon size".into());
    }
    if [80, 84, 88, 92, 96, 100, 104].map(field)
        == [0x41, 0, 32, 0xff0000, 0xff00, 0xff, 0xff000000]
    {
        let mut pixels = bytes
            .get(128..128 + (width * height * 4) as usize)
            .ok_or("Short BGRA texture")?
            .to_vec();
        for pixel in pixels.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        let rgba = image::RgbaImage::from_raw(width, height, pixels).ok_or("Invalid texture")?;
        return Ok(rgba.into());
    }
    Ok(image::load_from_memory_with_format(
        bytes,
        ImageFormat::Dds,
    )?)
}

fn main() -> Result<(), Box<dyn Error>> {
    let source = env::args_os().nth(1).ok_or("Missing DDS directory")?;
    let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources/sc2-icons-local");
    let catalog: serde_json::Value =
        serde_json::from_str(include_str!("../../resources/sc2-unit-icons.json"))?;
    let names: BTreeSet<_> = ["versus", "other", "map", "upgrades"]
        .into_iter()
        .flat_map(|key| catalog[key].as_object().unwrap().values())
        .filter_map(|value| value.as_str())
        .collect();
    fs::create_dir_all(&target)?;
    let mut count = 0;
    for name in &names {
        if !name.starts_with("btn-")
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err("Invalid texture name".into());
        }
        let path = Path::new(&source).join(format!("{name}.dds"));
        if path.is_file() {
            let image = decode(&fs::read(path)?)?;
            image.save_with_format(target.join(format!("{name}.png")), ImageFormat::Png)?;
            count += 1;
        }
    }
    println!("Imported {count}/{} local StarCraft II icons.", names.len());
    if count == 0 {
        return Err("No matching textures found".into());
    }
    Ok(())
}
