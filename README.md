<img src="admin/zwavews.png" width="200" />

# ioBroker.zwavews

[![NPM version](https://img.shields.io/npm/v/iobroker.zwavews.svg)](https://www.npmjs.com/package/iobroker.zwavews)
[![Downloads](https://img.shields.io/npm/dm/iobroker.zwavews.svg)](https://www.npmjs.com/package/iobroker.zwavews)
![Number of Installations](https://iobroker.live/badges/zwavews-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/zwavews-stable.svg)

[![NPM](https://nodei.co/npm/iobroker.zwavews.png?downloads=true)](https://nodei.co/npm/iobroker.zwavews/)

**Tests:**  
![Test and Release](https://github.com/arteck/ioBroker.zwavews/workflows/Test%20and%20Release/badge.svg)
![CodeQL](https://github.com/arteck/ioBroker.zwavews/actions/workflows/codeql.yml/badge.svg?branch=main)

## zwave-WS adapter for ioBroker

The `zwavews` adapter connects a [`zwave-js-ui`](https://zwave-js.github.io/zwave-js-ui/#/) to ioBroker and creates corresponding data points for devices, values, and statuses. This allows Z-Wave devices to be conveniently used in visualizations, logic, and automations.

The adapter runs [ioBroker.type-detector](https://github.com/ioBroker/ioBroker.type-detector) on supported value states separately for each Z-Wave endpoint. Detected types are stored on the device object in `native.typeDetector`, with endpoint-specific results in `native.typeDetectorEndpoints`. `native.commandClasses` lists command classes represented by node values without storing those values. Detection is refreshed after node initialization and value-add, value-remove or metadata events. Its status is recorded in `native.typeDetectorStatus`: `ok`, `no-values`, `stale` (incomplete or conflicting information), `read-error`, or `error`. Stale or failed results must not be assumed current.

Existing state roles are not changed by detection; a known role can be inferred temporarily for detection when a state has the generic `state` role. New states receive roles derived from the available metadata. A previously created `button.stop.blind` role on a `restorePrevious` value is incorrect and is logged as a warning, but is not changed automatically. Classification is heuristic: in particular, shutter direction and level scaling require device-specific verification.

New value states are writable only when the device metadata permits it; an explicitly read-only value supported by type detection also corrects an existing matching state's write permission without changing its role. Metadata arriving after an incomplete value event fills the initial state properties only if they have not been edited. Conflicting stored metadata is retained and marks detection as stale.


### Features
* **Real-time communication**: Instantly receives updates of device values and statuses via WebSocket.
* **Auto-Discovery**: Automatically creates and updates the device and state structure in ioBroker from the `zwave-js-ui` nodes.
* **Device Management**: View battery levels, connection status, and detailed device metrics right from the ioBroker interface.
* **Firmware Updates**: Observe firmware update progress directly via the adapter's logs and states.
* **State Control**: Send commands and update values natively through the ioBroker object tree.
* **Support for WebSocket**: You can connect to `zwave-js-ui` using WebSocket.

## Adapter Documentation

It is necessary to install zwave-js-ui (it is possible to migrate the zwave2 Devices to zwave-js-ui. Copy json cache file from /opt/iobroker/iobroker-data/zwave2/ into Z-Wave JS UI's store directory. then start zwave-js-ui) and activate WS communication. <br>
Switching from the zwave2 adapter is easy because all information is stored on the coordinator. <br>
You only need to wake up the battery-powered devices once so that zwave-js-ui can read them again or migrate it from zwave2. <br>

<img width="1444" height="740" alt="grafik" src="https://github.com/user-attachments/assets/876a81d3-04ab-43c6-914e-86772d0188e1" />
<p></p>


Activate WS Server Settings in `zwave-js-ui` we use the Home Assistant Settings for this:


<img width="1887" height="479" alt="grafik" src="https://github.com/user-attachments/assets/6ed8cf36-2d91-435f-91d7-86e430bb0c6c" />

## Changelog

### **WORK IN PROGRESS**
* (arteck) add typeDetector functions

### 1.2.1 (2026-12-23)
* (DutchmanNL) add inclusion of new devices: switch `info.inclusion` (open for 240 seconds, then closes itself; a refused stop is repeated; one the adapter opened is closed at once if it is still open after a lost connection or an adapter restart, end time in `info.inclusion_deadline`), countdown `info.inclusion_timeout`, messages `info.inclusion_message` (opened, closed, security classes, PIN, device joined, interview), S2 PIN via `info.inclusion_pin` (cleared at adapter start); security classes and PIN are answered only for an inclusion the adapter opened
* (DutchmanNL) fix "node added", "grant security classes" and "validate dsk and enter pin" events (read the fields Z-Wave JS sends); create `info.inclusion_status` and `info.exclusion_status`
* (DutchmanNL) fix: a reconnect to Z-Wave JS no longer fakes key presses or scene events: stateless values (metadata `stateful: false`: Central Scene keys, Scene Activation, the Basic and Multilevel Switch event) are created but no longer written with their fallback (0 = KeyPressed, scene 1); only a value notification writes them

### 1.2.0 (2026-11-15)
* (arteck) fix https://github.com/arteck/ioBroker.zwavews/issues/123
* (arteck) fix eventData

### 1.1.0 (2026-08-20)
* (arteck) fix reconnect ws
* (arteck) add re-interview button
* (arteck) fix admin

### 1.0.4 (2026-07-23)
* (arteck) reconnect optimization
* (arteck) notification handling
* (arteck) fix energy values

### 1.0.3 (2026-07-15)
* (arteck) fix thermostat set point

[Older changelogs can be found there](CHANGELOG_OLD.md)

## License

MIT License

Copyright (c) 2026 Arthur Rupp <arteck@outlook.com>,

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
