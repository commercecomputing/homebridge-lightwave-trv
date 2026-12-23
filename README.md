# homebridge-lightwave-trv

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Adds Lightwave radiator valves (TRVs) and thermostats paired to a **Link Plus** hub to Apple HomeKit. Each one shows in the Home app as a thermostat with:

- current room temperature
- target temperature (0.5 °C steps)
- Heat / Off mode. Off sets the valve to the "off" temperature, which is 5 °C unless you change it
- whether it is calling for heat (if the device reports it)
- battery level and low-battery warning (if the device reports it)
- the Lightwave room name added to its name, e.g. "Kitchen Radiator"

It uses Lightwave's public cloud API, so the Link Plus needs internet access.

## 1. Get your Lightwave tokens

1. Open the Lightwave app, or sign in at https://my.lightwaverf.com.
2. Go to **Settings > API Integration > Get Token** and enter your password.
3. Copy both values: the **API token** (sometimes called "basic") and the **refresh token**.

## 2. Install

Get the plugin folder onto your Homebridge machine (download the repository as a zip and unzip it, or `git clone` it).

**Official Homebridge image (Raspberry Pi etc.):** open the Homebridge web page, choose **Terminal** from the ⋮ menu, and run:

```bash
cd /var/lib/homebridge
npm install --install-links /path/to/homebridge-lightwave-trv
```

Don't use `sudo` in that terminal. `--install-links` copies the plugin into Homebridge rather than linking to your folder.

**Other installs:**

```bash
sudo npm install -g /path/to/homebridge-lightwave-trv
```

Then restart Homebridge.

## 3. Configure

In the Homebridge UI, open **Plugins > Lightwave TRV > Settings**, paste both tokens and save. Or add this to `config.json`:

```json
"platforms": [
  {
    "platform": "LightwaveTRV",
    "name": "Lightwave TRV",
    "apiToken": "<your API token>",
    "refreshToken": "<your refresh token>"
  }
]
```

Optional settings:

| Setting | Default | Meaning |
|---|---|---|
| `pollInterval` | 60 | Seconds between status checks (30–600) |
| `minTemperature` | 5 | Lowest target temperature in the Home app |
| `maxTemperature` | 30 | Highest target temperature |
| `offTemperature` | = min | Temperature set when you choose Off |
| `defaultTemperature` | 20 | Temperature used for "Heat" if no earlier one is known |
| `includeRoomName` | true | Put the Lightwave room in front of the name, e.g. "Bedroom TRV" |
| `exclude` | – | List of device names to keep out of HomeKit |
| `debug` | false | Log the raw Lightwave details for each TRV at startup |

Restart Homebridge. Your TRVs appear in the Home app as thermostats.

## Notes

- **Tokens:** Lightwave gives out a new refresh token each time one is used. The plugin saves the latest one in `lightwave-trv-token.json` in the Homebridge storage folder. If sign-in ever fails, get new tokens from the app and paste them into the settings.
- **Room names:** at startup the log says which room each TRV is in. The Home app keeps the name an accessory had when it was first added, so if names change later, remove the TRVs under Homebridge **Settings > Remove Single Cached Accessory** and restart (this also removes them from scenes and automations), or rename them in the Home app.
- **New and removed devices:** the plugin re-reads your Lightwave devices every hour, so a newly paired TRV appears without a restart. A TRV that disappears from Lightwave is only removed from HomeKit once it has been missing from at least 3 checks over 24 hours, so a short Lightwave outage can't wipe your rooms and automations. TRVs you add to `exclude` are removed straight away.
- **Native HomeKit:** if the Link Plus already shows these TRVs in the Home app, you'll get duplicates. Hide one set, or remove the hub's own HomeKit pairing.
- This is unofficial and not affiliated with Lightwave.

## Support this plugin

If this plugin is useful to you, you can buy me a coffee via [PayPal](https://www.paypal.me/PatrickMcMahon). Thank you!
