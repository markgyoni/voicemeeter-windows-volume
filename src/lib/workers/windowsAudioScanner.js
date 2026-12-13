import { EventEmitter } from "events";
import { startPowershellWorker, stopPowershellWorker } from "../runPowershell";
import * as coreAudio from "../coreAudio";

const labelAudioDevices = "AudioDeviceScanner";
const labelAllDevices = "AllDeviceScanner";
import * as chalk from "colorette";
import { getSettings } from "../managers/settingsManager";

let AudioEvents = new EventEmitter();
let started = null;
let volume = null;
let muted = null;

let audioDevices = [];
let allDevices = [];

const arraysEqual = (a, b) => {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (a.length !== b.length) return false;

  for (var i = 0; i < a.length; ++i) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const getVolume = () => {
  return volume;
};

const getMuted = () => {
  return muted;
};

const getDevices = () => {
  return audioDevices;
};

const setVolume = (newVolume) => {
  try {
    coreAudio.setVolume(newVolume);
  } catch (e) {
    console.log("Could not set Windows volume:", e.message);
  }
};

const setMuted = (isMuted) => {
  try {
    coreAudio.setMuted(isMuted);
  } catch (e) {
    console.log("Could not set Windows mute state:", e.message);
  }
};

let scannerInterval = null;
let lastScanAt = null;

// a gap this long between two scans means the system was asleep
const RESUME_GAP_MS = 5000;

const scan = () => {
  const now = Date.now();
  if (lastScanAt !== null && now - lastScanAt > RESUME_GAP_MS) {
    AudioEvents.emit("resume");
  }
  lastScanAt = now;

  let state;
  try {
    state = coreAudio.getState();
  } catch (e) {
    // no default output device right now; try again on the next tick
    return;
  }
  const newVolume = state.volume;
  const newMuted = state.muted;

  let firstStart = false;
  let volumeEvent = null;
  let muteEvent = null;

  if (volume !== newVolume) {
    if (volume === null) {
      firstStart = true;
    } else {
      volumeEvent = { old: volume, new: newVolume };
    }
    volume = newVolume;
  }
  if (muted !== newMuted) {
    if (muted !== null) {
      muteEvent = { old: muted, new: newMuted };
    }
    muted = newMuted;
  }

  if (firstStart) {
    AudioEvents.emit("started");
  }
  if (volumeEvent) {
    AudioEvents.emit("volume", volumeEvent);
  }
  if (muteEvent) {
    AudioEvents.emit("mute", muteEvent);
  }
};

const startAudioScanner = (interval) => {
  if (started) {
    return;
  }
  started = true;
  scan();
  scannerInterval = setInterval(scan, interval);
};

const stopAudioScanner = () => {
  clearInterval(scannerInterval);
  scannerInterval = null;
  AudioEvents.emit("stopped");
  started = false;
};

const startAudioDeviceScanner = () => {
  startPowershellWorker({
    interval: 5000,
    label: labelAudioDevices,
    command: "get-wmiobject win32_sounddevice | Out-Host;",
    onResponse: (data) => {
      // remaining data is active audio device status. if we need more
      // data control later, we can split the lines via regex /\s{2,}/
      // which will give us a 2 dimensional array of device info
      // (the first two indexes will be headers, and then divider lines)
      let newDevices = data;
      let events = {
        device: {
          enable: false,
          data: null,
        },
      };

      if (newDevices.length > 0 && !arraysEqual(audioDevices, newDevices)) {
        if (audioDevices.length > 0) {
          let devicesAdded = newDevices.filter(
            (x) => !audioDevices.includes(x)
          );
          let devicesRemoved = audioDevices.filter(
            (x) => !newDevices.includes(x)
          );

          events.device.enable = true;
          events.device.data = {
            old: audioDevices.length,
            new: newDevices.length,
            added: devicesAdded,
            removed: devicesRemoved,
          };
        }

        if (events.device.enable) {
          AudioEvents.emit("audio_device", events.device.data);
        }

        audioDevices = Array.from(newDevices);
      }

      newDevices = null;
    },
  });
};
const stopAudioDeviceScanner = () => {
  stopPowershellWorker(labelAudioDevices);
};

// make this an async function
const startAnyDeviceScanner = async () => {
  startPowershellWorker({
    interval: 5000,
    label: labelAllDevices,
    command:
      "Get-PnpDevice -PresentOnly | Select-Object FriendlyName |Out-Host;",
    onResponse: (devices) => {
      devices.shift();
      devices.shift();

      let settings = getSettings();
      // remove any devices that are in the blacklist
      if (settings.device_blacklist) {
        devices = devices.filter((device) => {
          return !settings.device_blacklist.includes(device);
        });
      }

      if (
        devices.length > 0 &&
        allDevices.length > 0 &&
        !arraysEqual(allDevices, devices)
      ) {
        // the devices array has many duplicates, so when figuring out which
        // are new, we need to count occurrences of each device name instead
        // of just checking if it exists in the array
        let deviceCounts = {};
        devices.forEach((device) => {
          deviceCounts[device] = (deviceCounts[device] || 0) + 1;
        });
        let allDeviceCounts = {};
        allDevices.forEach((device) => {
          allDeviceCounts[device] = (allDeviceCounts[device] || 0) + 1;
        });
        let devicesAdded = [];
        let devicesRemoved = [];
        for (let device in deviceCounts) {
          if (
            deviceCounts[device] > allDeviceCounts[device] ||
            !allDeviceCounts[device]
          ) {
            devicesAdded.push(device);
          }
        }
        for (let device in allDeviceCounts) {
          if (
            allDeviceCounts[device] > deviceCounts[device] ||
            !deviceCounts[device]
          ) {
            devicesRemoved.push(device);
          }
        }

        // trigger events
        if (devicesAdded.length > 0 || devicesRemoved.length > 0) {
          let events = {
            device: {
              enable: true,
              data: {
                old: allDevices.length,
                new: devices.length,
                added: devicesAdded,
                removed: devicesRemoved,
              },
            },
          };
          if (events.device.enable) {
            AudioEvents.emit("any_device", events.device.data);
          }
        }
      }
      allDevices = Array.from(devices);
    },
  });
};
const stopAnyDeviceScanner = () => {
  stopPowershellWorker(labelAllDevices);
};

export {
  startAnyDeviceScanner,
  stopAnyDeviceScanner,
  startAudioDeviceScanner,
  stopAudioDeviceScanner,
  startAudioScanner,
  stopAudioScanner,
  getDevices,
  getVolume,
  setVolume,
  getMuted,
  setMuted,
  AudioEvents,
};
