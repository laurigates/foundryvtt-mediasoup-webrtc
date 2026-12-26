import { afterEach, describe, expect, it, vi } from 'vitest';
import { TypedEmitter } from '../../src/client/TypedEmitter';

type Events = { joined: string; left: string };

class Emitter extends TypedEmitter<Events> {
  send<K extends keyof Events>(event: K, payload: Events[K]): void {
    this.emit(event, payload);
  }
}

afterEach(() => vi.restoreAllMocks());

describe('TypedEmitter', () => {
  it('calls every listener of the event, and only those', () => {
    const emitter = new Emitter();
    const [first, second, other] = [vi.fn(), vi.fn(), vi.fn()];
    emitter.on('joined', first);
    emitter.on('joined', second);
    emitter.on('left', other);
    emitter.send('joined', 'alex');
    expect(first.mock.calls).toEqual([['alex']]);
    expect(second.mock.calls).toEqual([['alex']]);
    expect(other).not.toHaveBeenCalled();
  });

  it('does nothing when nobody listens', () => {
    expect(() => new Emitter().send('joined', 'alex')).not.toThrow();
  });

  it('stops calling a listener removed by off() or by the returned function', () => {
    const emitter = new Emitter();
    const [first, second] = [vi.fn(), vi.fn()];
    const removeFirst = emitter.on('joined', first);
    emitter.on('joined', second);
    removeFirst();
    emitter.send('joined', 'a');
    emitter.off('joined', second);
    emitter.send('joined', 'b');
    expect(first).not.toHaveBeenCalled();
    expect(second.mock.calls).toEqual([['a']]);
  });

  it('calls a once() listener for the next event only', () => {
    const emitter = new Emitter();
    const [listener, cancelled] = [vi.fn(), vi.fn()];
    emitter.once('joined', listener);
    emitter.once('joined', cancelled)();
    emitter.send('joined', 'a');
    emitter.send('joined', 'b');
    expect(listener.mock.calls).toEqual([['a']]);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('removes the listeners of one event, or all of them', () => {
    const emitter = new Emitter();
    emitter.on('joined', vi.fn());
    emitter.on('joined', vi.fn());
    emitter.on('left', vi.fn());
    expect(emitter.listenerCount('joined')).toBe(2);
    emitter.removeAllListeners('joined');
    expect([emitter.listenerCount('joined'), emitter.listenerCount('left')]).toEqual([0, 1]);
    emitter.removeAllListeners();
    expect(emitter.listenerCount('left')).toBe(0);
  });

  it('logs a listener that throws and still calls the others', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const emitter = new Emitter();
    const error = new Error('boom');
    const after = vi.fn();
    emitter.on('joined', () => {
      throw error;
    });
    emitter.on('joined', after);
    emitter.send('joined', 'alex');
    expect(after).toHaveBeenCalledWith('alex');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"joined"'), error);
  });
});
