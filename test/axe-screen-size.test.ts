import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxeBackend } from '../src/driver/axe-backend.js';
import { SimctlBackend } from '../src/driver/simctl-backend.js';
import type { DeviceInfo } from '../src/shared/types.js';

const booted: DeviceInfo = {
  udid: 'NEW-1',
  name: 'iPhone Next',
  deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Next',
  runtime: 'iOS 27.2',
  state: 'Booted',
  // What the fallback model table gives a model it does not know
  screenPoints: { width: 393, height: 852, scale: 3 },
  orientation: 'portrait',
};

function backendWithRoot(frame: { x: number; y: number; width: number; height: number }) {
  const backend = new AxeBackend('/nonexistent/axe');
  const send = vi.fn(async () => ({ success: true, data: { result: [{ type: 'Application', frame, children: [] }] } }));
  (backend as any).pool = { send, dispose() {}, closeDevice() {} };
  return { backend, send };
}

describe('AxeBackend screen size measurement', () => {
  afterEach(() => vi.restoreAllMocks());

  it('replaces the fallback table size with the accessibility root size of a booted simulator', async () => {
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...booted }]);
    const { backend, send } = backendWithRoot({ x: 0, y: 0, width: 466, height: 678 });

    const [first] = await backend.listDevices();
    expect(first.screenPoints).toEqual({ width: 466, height: 678, scale: 3 });

    // Measured once; later listings reuse it without another describe-ui
    await backend.listDevices();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stores the size portrait-normalized when measured in landscape', async () => {
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...booted }]);
    const { backend } = backendWithRoot({ x: 0, y: 0, width: 956, height: 440 });

    const [dev] = await backend.listDevices();
    expect(dev.screenPoints).toEqual({ width: 440, height: 956, scale: 3 });
    expect(dev.orientation).toBe('landscape');
  });

  it('ignores a root that is not anchored at the origin and keeps the table size', async () => {
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...booted }]);
    const { backend } = backendWithRoot({ x: 0, y: 40, width: 393, height: 600 });

    const [dev] = await backend.listDevices();
    expect(dev.screenPoints).toEqual({ width: 393, height: 852, scale: 3 });
  });

  it('re-measures on request, e.g. after a foldable switches screens', async () => {
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...booted }]);
    const { backend, send } = backendWithRoot({ x: 0, y: 0, width: 466, height: 678 });
    await backend.listDevices();

    send.mockResolvedValueOnce({
      success: true,
      data: { result: [{ type: 'Application', frame: { x: 0, y: 0, width: 402, height: 874 }, children: [] }] },
    });
    await backend.measureScreen('NEW-1');
    const [dev] = await backend.listDevices();
    expect(dev.screenPoints).toEqual({ width: 402, height: 874, scale: 3 });
  });

  it('leaves measuring to the native element-tree helper when it is available', async () => {
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...booted }]);
    const { backend, send } = backendWithRoot({ x: 0, y: 0, width: 466, height: 678 });
    backend.measureScreensOnList = false;

    const [dev] = await backend.listDevices();
    expect(send).not.toHaveBeenCalled();
    expect(dev.screenPoints).toEqual({ width: 393, height: 852, scale: 3 });
  });

  it('does not measure simulators that are not booted', async () => {
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...booted, state: 'Shutdown' }]);
    const { backend, send } = backendWithRoot({ x: 0, y: 0, width: 466, height: 678 });

    const [dev] = await backend.listDevices();
    expect(send).not.toHaveBeenCalled();
    expect(dev.screenPoints.width).toBe(393);
  });
});
