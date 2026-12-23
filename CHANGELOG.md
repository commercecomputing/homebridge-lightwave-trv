# Changelog

All notable changes to this plugin are listed here.

## 1.2.4

- A TRV missing from Lightwave's device list is no longer removed from HomeKit straight away. It's kept, with its room and automations, until it has been missing from at least 3 checks over 24 hours. If Lightwave returns no TRVs at all, nothing is removed. (Thanks to @bwp91 for the suggestion.)
- The device list is re-read every hour, so newly paired TRVs and name changes appear without restarting Homebridge.
- Added the Verified by Homebridge badge to the README.

## 1.2.3

- Adds a PayPal donation link (shown as the donate button in the Homebridge UI and in the README).

## 1.2.2

- Settings: required fields are now declared the standard JSON Schema way, so the settings form validates correctly.
- Declares HomeKit (HAP) support in the package keywords.

## 1.2.1

- Supports the current Node.js LTS versions: 22, 24 and 26.
- If the plugin hasn't been set up yet, it now logs a short note instead of an error and stays idle until you add your tokens.
- Added this changelog.

## 1.2.0

- Looks up each TRV's room from its Lightwave group, so a TRV called "Radiator" in the Kitchen shows as "Kitchen Radiator".
- More detail in the log when `debug` is turned on.

## 1.1.0

- Adds the Lightwave room name to each TRV's name (`includeRoomName`, on by default).
- New `debug` setting that logs the raw Lightwave details for each TRV at startup.

## 1.0.0

- First release. Lightwave Link Plus thermostats and radiator valves (TRVs) appear in HomeKit as thermostats, with current and target temperature, Heat/Off, heating status and battery level.
