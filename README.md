<h1 align="center">Rejourney SDKs</h1>

<p align="center">
  <a href="https://rejourney.co"><strong>Website</strong></a> ·
  <a href="https://rejourney.co/docs"><strong>Documentation</strong></a>
</p>

Client SDKs for [Rejourney](https://rejourney.co): session replay, product
analytics, and crash, ANR and error reporting for web and mobile apps.

| Platform | Source | Install |
| --- | --- | --- |
| Web | [`packages/browser`](packages/browser) | `npm install @rejourneyco/browser` |
| React Native / Expo | [`packages/react-native`](packages/react-native) | `npm install @rejourneyco/react-native` |
| iOS (Swift) | [`packages/ios`](packages/ios) | Swift Package Manager, see below |
| Flutter | [`packages/rejourney`](packages/rejourney) | `flutter pub add rejourney` |
| Unity | [`packages/unity`](packages/unity) | Unity Package Manager, see below |

### iOS

```swift
.package(url: "https://github.com/rejourneyco/rejourney", from: "0.5.2")
```

### Unity

Install the `.tgz` from the
[Unity SDK release](https://github.com/rejourneyco/rejourney/releases/tag/unity-v0.1.3)
through Package Manager, or add this to `Packages/manifest.json`:

```json
"co.rejourney.unity": "https://github.com/rejourneyco/rejourney.git?path=/packages/unity#unity-v0.1.3"
```

## Development

[`packages/core`](packages/core) holds the native recording code shared by the
SDKs. Edit it there, then run `node scripts/sync-sdk-core.mjs` to update the
copies in each package.

```bash
npm ci --ignore-scripts
npm run sync:check
npm test
```

## License

Apache 2.0. See [LICENSE](LICENSE). Report security issues as described in
[SECURITY.md](SECURITY.md).
