/* camera-motion.test.ts: How long HomeKit's motion sensor stands for a motion Protect is still reporting, driven through the real camera, its lastMotion observer and the
 * real event dispatcher.
 *
 * Protect moves a camera's lastMotion when a motion starts and again when it ends, and holds isMotionDetected in between. Without the hold, a motion longer than
 * Motion.Duration clears while something is still moving, and the lastMotion of its end then reports it a second time.
 */
import type { Camera, ProtectCameraConfig } from "unifi-protect";
import { Characteristic, Service, TestStateStore, makeProtectState, makeTestAccessory } from "../../testing.helpers.ts";
import { TestCameraProjection, makeCameraConfig } from "../testing.helpers.ts";
import { afterEach, describe, test } from "node:test";
import { G2_PRO_CHANNELS } from "../../camera.fixtures.ts";
import { PROTECT_MOTION_HOLD_LIMIT } from "../../settings.ts";
import { ProtectCamera } from "./camera.ts";
import type { ProtectNvr } from "../../nvr/nvr.ts";
import assert from "node:assert/strict";
import { configured } from "../device-base.ts";
import { makeTestNvr } from "../../nvr/testing.helpers.ts";
import { settle } from "homebridge-plugin-utils/testing";

const DURATION = 60;
const START = 1700000000000;

interface MotionCamera {

  end: () => void;
  detect: (type: string) => void;
  detectMotion: (enabled: boolean) => void;
  force: (detected: boolean) => void;
  health: (healthy: boolean) => void;
  pass: (seconds: number) => void;
  patch: (patch: Partial<ProtectCameraConfig>) => Promise<void>;
  record: (recording: boolean) => void;
  reports: () => number;
  sensor: () => unknown;
  stall: (seconds: number) => void;
}

describe("a motion Protect is still reporting (camera-motion)", () => {

  let built: MotionCamera | undefined;

  afterEach(() => {

    built?.end();
    built = undefined;
  });

  // Build a camera without smart detection, a third-party camera's shape, whose bare motion is what trips its motion sensor, or one whose smart detection does.
  async function buildMotionCamera(smart = false, duration = DURATION): Promise<MotionCamera> {

    const cameraConfig = makeCameraConfig({ channels: G2_PRO_CHANNELS, ...(smart ? { featureFlags: { hasSmartDetect: true, smartDetectTypes: ["person"] } } : {}) });
    const store = new TestStateStore(makeProtectState({ cameras: [cameraConfig] }));
    const { clock, controller, logEntries, nvr } = makeTestNvr({ store, userOptions: [ "Enable.Log.Motion", "Enable.Motion.Duration=" + duration.toString(),
      ...(smart ? ["Enable.Motion.SmartDetect"] : []) ] });
    const accessory = makeTestAccessory("Test Camera", "74ACB9000001");
    const camera = configured(new ProtectCamera(nvr as unknown as ProtectNvr, accessory, new TestCameraProjection(cameraConfig.id, store) as unknown as Camera));

    await settle();

    return {

      detect: (type): void => { nvr.events.motionEventHandler(camera, [type]); },
      detectMotion: (enabled): void => { accessory.context.detectMotion = enabled; },
      end: (): void => { camera.cleanup(); controller.abort(); },
      force: (detected): void => { accessory.getService(Service.MotionSensor)?.updateCharacteristic(Characteristic.MotionDetected, detected); },
      health: (healthy): void => { nvr.client.connection.isHealthy = healthy; },

      // Second by second, since the test clock moves a whole step before it runs what came due, and a timer armed on the way would count from the step's end.
      pass: (seconds): void => { for(let second = 0; second < seconds; second++) { clock.advance(1000); } },
      patch: async (patch): Promise<void> => { store.pushCameraPatch(cameraConfig.id, patch); await settle(); },
      record: (recording): void => { assert.ok(camera.stream); camera.stream.hksv = { isRecording: recording } as unknown as typeof camera.stream.hksv; },
      reports: (): number => logEntries.filter(entry => entry.message.includes("Motion detected.")).length,
      sensor: (): unknown => accessory.getService(Service.MotionSensor)?.getCharacteristic(Characteristic.MotionDetected).value,
      stall: (seconds): void => { clock.advance(seconds * 1000); }
    };
  }

  test("reports a motion longer than Motion.Duration once, and clears that long after it ends", async () => {

    built = await buildMotionCamera();

    // The timing a third-party camera reported on 2026-12-28: a motion of 128 seconds, its end arriving as a cleared flag and then a new lastMotion.
    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(128);

    assert.equal(built.sensor(), true, "the sensor stands while Protect still reports the motion");

    await built.patch({ isMotionDetected: false });
    await built.patch({ lastMotion: START + (128 * 1000) });

    assert.equal(built.reports(), 1, "the end of the motion is not a second motion");

    built.pass(DURATION - 1);

    assert.equal(built.sensor(), true, "the sensor stands for Motion.Duration after the motion ends");

    built.pass(1);

    assert.equal(built.sensor(), false, "and then clears");

    await built.patch({ isMotionDetected: true, lastMotion: START + (300 * 1000) });

    assert.equal(built.reports(), 2, "a later motion is reported as a new one");
  });

  test("reports a new motion after motion detection was off while the last one ended", async () => {

    built = await buildMotionCamera();

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(5);
    built.detectMotion(false);
    built.pass(5);
    await built.patch({ isMotionDetected: false });
    await built.patch({ lastMotion: START + (10 * 1000) });
    built.pass(20);
    built.detectMotion(true);
    built.pass(60);
    await built.patch({ isMotionDetected: true, lastMotion: START + (90 * 1000) });

    assert.equal(built.reports(), 2, "the motion that ended unseen does not hold back the next one");
  });

  test("does not report the end of a motion whose hold is looked at between the cleared flag and the new lastMotion", async () => {

    built = await buildMotionCamera();

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass((DURATION * 2) - 1);
    await built.patch({ isMotionDetected: false });
    built.pass(1);
    await built.patch({ lastMotion: START + (DURATION * 2 * 1000) });

    assert.equal(built.reports(), 1, "the end of the motion is not a second motion");
  });

  test("reports a new motion after motion detection was off while a held one ended", async () => {

    built = await buildMotionCamera();

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(DURATION + 5);
    built.detectMotion(false);
    built.pass(5);
    await built.patch({ isMotionDetected: false });
    await built.patch({ lastMotion: START + (70 * 1000) });
    built.pass(10);
    built.detectMotion(true);
    built.pass(10);
    await built.patch({ isMotionDetected: true, lastMotion: START + (90 * 1000) });

    assert.equal(built.reports(), 2, "the hold went as motion detection did, so the next motion is a new one");
  });

  test("reports a smart detection after recording was turned off during a held motion", async () => {

    built = await buildMotionCamera(true);

    built.record(true);
    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(DURATION + 5);

    assert.equal(built.sensor(), true, "recorded, the camera's bare motion holds its sensor");

    built.record(false);
    built.force(false);
    built.pass(25);
    built.detect("person");

    assert.equal(built.sensor(), true, "the hold went as recording did, so the smart detection raises the sensor");
  });

  test("reports a smart detection right after recording and a held motion ended", async () => {

    built = await buildMotionCamera(true);

    built.record(true);
    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(DURATION + 5);
    built.record(false);
    built.force(false);
    await built.patch({ isMotionDetected: false });
    await built.patch({ lastMotion: START + (65 * 1000) });
    built.pass(1);
    built.detect("person");

    assert.equal(built.sensor(), true, "a smart detection raises a sensor that is down, whatever window still runs");
  });

  test("reports motion again after turning recording off cleared the sensor", async () => {

    built = await buildMotionCamera();

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(DURATION / 2);

    // What the camera stack does as HomeKit turns recording off. The window it leaves running must not swallow the controller's next update.
    built.force(false);
    built.pass(1);
    await built.patch({ lastMotion: START + (31 * 1000) });

    assert.equal(built.sensor(), true, "the motion still going on raises the sensor again");
  });

  test("does not report the end of a motion whose sensor turning recording off cleared", async () => {

    built = await buildMotionCamera();

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(DURATION / 3);
    built.force(false);
    built.pass(10);
    await built.patch({ isMotionDetected: false });
    await built.patch({ lastMotion: START + (30 * 1000) });

    assert.equal(built.reports(), 1, "the end of the motion is not a second motion");
  });

  test("does not hold a smart detection on the bare motion around it", async () => {

    built = await buildMotionCamera(true);

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.detect("person");
    built.pass(DURATION);

    assert.equal(built.sensor(), false, "the smart detection's own window decides, so the next one is reported");
  });

  test("reports a motion that starts while the controller is out of reach as a new one", async () => {

    built = await buildMotionCamera();

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.health(false);
    built.pass(DURATION);

    assert.equal(built.sensor(), false, "a report the controller can no longer vouch for holds nothing");

    built.health(true);
    await built.patch({ lastMotion: START + (100 * 1000) });

    assert.equal(built.reports(), 2, "the motion found on the way back is a new one");
  });

  test("clears a motion whose end never arrives", async () => {

    built = await buildMotionCamera(false, 90);

    await built.patch({ isMotionDetected: true, lastMotion: START });
    built.pass(100);

    // A look that comes late, as on a busy host. The time it took counts.
    built.stall(3);
    built.pass(PROTECT_MOTION_HOLD_LIMIT + 90 - 103 - 1);

    assert.equal(built.sensor(), true, "the sensor stands up to the limit");

    built.pass(1);

    assert.equal(built.sensor(), false, "the sensor does not stand forever on a flag the controller never clears");
  });
});
