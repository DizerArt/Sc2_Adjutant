# Local speech models

SC2 Adjutant Compose uses Piper ONNX voices for English, Russian and German. The active
model runs in a local WebView2 worker. The application does not send speech
text to a server. It loads one acoustic model at a time. The Adjutant effect is
original audio processing applied after synthesis. It uses no game recordings.

## Developer setup

From 02_application, run **npm ci** to stage the WebAssembly runtime, then
**npm run voice:download:all** for all five voices. For the standard set (Amy, Natasha and Kerstin),
run **npm run voice:download**. Run **npm run voice:check** to verify the full
set offline. Each voice needs its .onnx and .onnx.json files. Allow about
302 MiB for all five pairs.

The downloader pins SHA-256 digests in scripts/download-voice-models.cjs.
It checks existing files, fetches missing files only and leaves mismatched
files untouched. Keep these binary resources outside Git. Tauri prepares all
five models before a production build. Development startup and installed copies
read only local files. A missing model is marked in the voice selector.

## Sources and attribution

| Model | Source and training data information |
| --- | --- |
| de_DE-kerstin-medium | [Piper model card](https://huggingface.co/rhasspy/piper-voices/blob/496a42ec36e99a5b544de784a102fbbb35b9967d/de/de_DE/kerstin/medium/MODEL_CARD). [OHF-Voice datasets](https://github.com/OHF-Voice/voice-datasets), CC0. The card credits the Hi-Fi TTS reader 92 base voice, Cori Samuel. |
| ru_RU-natasha-medium | [Piper model card](https://huggingface.co/rhasspy/piper-voices/blob/496a42ec36e99a5b544de784a102fbbb35b9967d/ru/ru_RU/natasha/medium/MODEL_CARD). [SOVA TTS, Natasha](http://dataset.sova.ai/SOVA-TTS/natasha), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The card credits the Hi-Fi TTS reader 92 base voice, Cori Samuel. |
| ru_RU-irina-medium | [Piper model card](https://huggingface.co/diffusionstudio/piper-voices/blob/840e38a7e26d813bd6221b78cfbaefa3585b3f71/ru/ru_RU/irina/medium/MODEL_CARD). The card links to [RHVoice](https://github.com/RHVoice/RHVoice) and lists the dataset license as unknown. |
| en_US-amy-medium | [Piper model card](https://huggingface.co/diffusionstudio/piper-voices/blob/840e38a7e26d813bd6221b78cfbaefa3585b3f71/en/en_US/amy/medium/MODEL_CARD). The card refers to [MycroftAI Mimic 3 voices](https://github.com/MycroftAI/mimic3-voices) for dataset terms. |
| en_US-glados | [dnhkng/GLaDOS, model release 0.1](https://github.com/dnhkng/GLaDOS/releases/tag/0.1) and [configuration](https://github.com/dnhkng/GLaDOS/blob/main/models/TTS/glados.json). Existing English profile selections remain supported. |

The downloader preserves the upstream model weights and configuration bytes.
Review each model's distribution terms and attributions before public release.
