<p align="center">
  <img style="width:48%" alt="Light mode" src="https://github.com/user-attachments/assets/8b84516f-5384-47d2-bb5e-ce2dd78e5b18" />
  <img style="width:48%" alt="Dark mode" src="https://github.com/user-attachments/assets/6c03a671-1a2a-42c5-b5ab-0cd6a66030bf" />
</p>

<table align="center">
  <tr>
    <td valign="top">
      <img height="200" alt="Wilkes" src="https://github.com/user-attachments/assets/d64c15a4-4aad-4cc6-ba20-d243dbb0c21f" />
    </td>
    <td valign="top">
      <h1>Wilkes</h1>
      <p>Perform exact or semantic search across multiple PDFs and text files, with highlights.</p>
      <p>This project aims to provide a <strong>plug-and-play</strong>, cross-platform solution for local semantic search.</p>
    </td>
  </tr>
</table>

## Features
- Document viewer with match highlighting
- **Local semantic search**: uses open-source embedding models; no cloud
  - You can choose from a set of predefined models or any HuggingFace model
- Fully configurable: adjust embedding chunk size and overlap, or just use the default settings
- Cross-platform: works on Windows, Linux, and macOS
- Send files to other Wilkes on your local network
- Web version

## Installation
### Desktop
- macOS: [wilkes-aarch64-apple-darwin](https://github.com/leonrjg/Wilkes/releases)
- Windows: [wilkes-x86_64-pc-windows-msvc](https://github.com/leonrjg/Wilkes/releases)
- Linux: [wilkes-x86_64-unknown-linux-gnu](https://github.com/leonrjg/Wilkes/releases)

### Docker
Docker allows you to run software in isolation from your system.

```shell
docker run --rm -p 2000:2000 -v wilkes-data:/data ghcr.io/leonrjg/wilkes:latest
# Now you can visit localhost:2000
```

The API is unauthenticated: anyone who can reach the port can read and change the
library. To require a token, set `WILKES_API_TOKEN` (`-e WILKES_API_TOKEN=...`);
every request then carries it as `Authorization: Bearer <token>`, and the web
interface asks for it once.

If you want to build locally instead:

```shell
git clone https://github.com/leonrjg/Wilkes
cd Wilkes
docker compose up
# Now you can visit localhost:2000
```

### Running models on another computer
A desktop Wilkes can have another Wilkes compute its embeddings, generate its
text, read its drafts (LOVM), or any of the three — a desktop computer with a GPU
doing the work for a laptop, say. The library, its index and text extraction stay
on the laptop; only text goes out, and vectors, generated text or measurements
come back.

1. On the computer doing the work, turn on Settings › Servers › HTTP API with a
   bind address the laptop can reach (`0.0.0.0`, or its LAN or Tailscale address).
   *Require bearer token* there is optional; with it on, copy the token. A
   `wilkes-server` works too.
2. On the laptop, open Settings › Semantic Search › Models and turn on *Embed on
   another Wilkes*, Settings › Generation › LLMs and turn on *Generate on another
   Wilkes*, or Settings › LOVM and turn on *Read on another Wilkes*. Enter the other computer's address (`http://192.168.1.20:2020`) and, if
   it requires one, its token. The three are set separately and can name different
   computers.

Models download on the computer doing the work, with progress shown on the laptop.
With Ollama as the generation backend, the models are the ones in the other
computer's Ollama, which it need not expose itself. An index built either way stays
usable after switching back, as long as the model is the same. While the other
computer cannot be reached, what runs there (semantic search and indexing,
generation, or reading drafts) stops until it can be, or until the setting is
turned off.

### Demo
You can visit https://demo.wilkes.app to use the app online with your own sample files.
The demo is reset every hour.

## Why? | Similar software
- [Recoll](https://www.recoll.org/) is complex and has no first-party PDF support
- [Clapgrep](https://github.com/luleyleo/clapgrep) is good but only for Linux
- [Docfetcher](https://docfetcher.sourceforge.io/) (Free) doesn't show highlights
- [Baloo](https://github.com/kde/baloo) is only for Linux
- [Open Notebook](https://github.com/lfnovo/open-notebook) requires setting up Ollama and has no exact search
- [Semantra](https://github.com/freedmand/semantra) has no exact search and is unmaintained
- [Semantic](https://github.com/Bklieger/Semantic) is single-file and unmaintained
- [File-Brain](https://github.com/Hamza5/file-brain) looks pretty good, actually - I found this later :)
- Most others are terminal-based

## Engines

- **FastEmbed** (Default)
  - Default model: `all-miniLM-L6-v2-onnx` 
- [**Sentence Transformers**](https://www.sbert.net/) (SBERT) via Python
  - Default model: `e5-small-v2`
  - This has the widest variety of models. The app sets up the Python it needs by itself, along with a separate environment for any model that needs different packages. Settings → Workers lists them and removes them.
- **Candle**
  - Default model: `all-miniLM-L6-v2`

## Q&A
- What model should I use?
  - You can use those marked as "Recommended", try multiple, or just use the default model. You can check the [MTEB ranking](https://huggingface.co/spaces/mteb/leaderboard) and use any model from that list (through specific engines). Note that the top 10 of the ranking are too large to run on consumer hardware.

## MCP

The desktop app can expose Wilkes' document and literature tools to regular Claude Code and Codex sessions.

## Interface

<a href="https://github.com/user-attachments/assets/bd843c52-45c7-4559-bfa9-8adc0849d9b3">
  <img width="100%" alt="Wilkes interface" src="https://github.com/user-attachments/assets/bd843c52-45c7-4559-bfa9-8adc0849d9b3" />
</a>

<p align="center">
  <a href="https://github.com/user-attachments/assets/d2018970-5270-467d-9cc5-49a00ad5fa53"><img width="15%" alt="Wilkes interface screenshot 1" src="https://github.com/user-attachments/assets/d2018970-5270-467d-9cc5-49a00ad5fa53" /></a>
  <a href="https://github.com/user-attachments/assets/8967b389-ad7b-4c2b-8724-c3cd4959b8be"><img width="15%" alt="Wilkes interface screenshot 2" src="https://github.com/user-attachments/assets/8967b389-ad7b-4c2b-8724-c3cd4959b8be" /></a>
  <a href="https://github.com/user-attachments/assets/c87bf249-63ba-4b07-b0dd-b6dbdf53257a"><img width="15%" alt="Wilkes interface screenshot 3" src="https://github.com/user-attachments/assets/c87bf249-63ba-4b07-b0dd-b6dbdf53257a" /></a>
  <a href="https://github.com/user-attachments/assets/62178660-77c3-4708-a817-dd59166934cf"><img width="15%" alt="Wilkes interface screenshot 4" src="https://github.com/user-attachments/assets/62178660-77c3-4708-a817-dd59166934cf" /></a>
  <a href="https://github.com/user-attachments/assets/9e71a66c-04cc-4b19-98b5-c491089febc1"><img width="15%" alt="Wilkes interface screenshot 5" src="https://github.com/user-attachments/assets/9e71a66c-04cc-4b19-98b5-c491089febc1" /></a>
  <a href="https://github.com/user-attachments/assets/9c91e67d-654d-4f1d-aaf0-5a735546b3dc"><img width="15%" alt="Wilkes interface screenshot 6" src="https://github.com/user-attachments/assets/9c91e67d-654d-4f1d-aaf0-5a735546b3dc" /></a>
</p>

If you have feature requests, feel free to open an issue (or a PR).

## Contributing
<img alt="Coverage" src="https://img.shields.io/badge/coverage-82%25-green" />
Contributions are welcome! Please fork the repository and submit a pull request with your changes.

## License
Licensed under either of [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE) at your option.
