# PureTV for LG webOS TV

A maximally compatible LG webOS TV port of PureTV (compatible with **webOS 3.5 through webOS 25**, covering 2017–2025 LG Smart TVs).

## Architecture

- **`app/`**: Pure ES5 + Chromium 53+ compatible 10-foot TV UI with all 5 PureTV themes (including **Pure Black OLED**), 5-way D-pad + LG Magic Remote support, floating auto-hiding player bars, live delay display, side-by-side chat with Twitch/7TV/BTTV/FFZ emotes, and QR Device-Code sign-in.
- **`service/`**: Bundled Node.js webOS JS Service (`com.puretv.twitch.webos.service`) running locally on the TV. Handles CORS-free Twitch GQL/Helix/OAuth calls and runs PureTV's **VAFT ad-blocking HLS proxy** (`popout` primary → `embed`/`site` seamless backup swap → `ManifestRewriter` pod stripping + `HlsTimelineNormalizer`) feeding the TV's hardware-accelerated `<video>` HLS decoder.

## Build the `.ipk`

```bash
cd "/Users/mark/_Vibe Coding Projects/puretv/app-webos"
./build-ipk.sh
```

Output: `app-webos/dist/com.puretv.twitch.webos_1.18.0_all.ipk`

## Sideload onto your LG TV over Wi-Fi

1. **On your LG TV**:
   - Open the **LG Content Store / Apps**, install **Developer Mode**, and sign in with a free LG Developer account.
   - Open **Developer Mode**, turn **Dev Mode Status** ON, turn **Key Server** ON, and note your TV's **IP Address** and **Passphrase**.
2. **On your Mac** (one-time device setup + install):
   ```bash
   cd "/Users/mark/_Vibe Coding Projects/puretv/app-webos"
   ares-setup-device
   ares-novacom --device <YOUR_TV_NAME> --getkey
   ares-install --device <YOUR_TV_NAME> dist/com.puretv.twitch.webos_1.18.0_all.ipk
   ares-launch --device <YOUR_TV_NAME> com.puretv.twitch.webos
   ```

## LG Remote Controls

- **D-pad / Magic Remote**: Navigate and select
- **OK (during stream)**: Show/hide floating player bars
- **Left / Right (bars hidden)** or **Red button**: Toggle live chat
- **Fast-Forward / Rewind** or **Green button**: Change stream quality
- **Yellow button**: Toggle Low Latency mode
- **Channel Up / Down**: Flip to next/previous live channel
- **Play / Pause**: Pause (unpausing live rejoins at the live edge)
- **Back**: Hide bars / close player / go back
