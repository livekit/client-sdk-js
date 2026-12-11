/* eslint-disable @typescript-eslint/no-unused-vars */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataTrackHandle, DataTrackHandleAllocator } from './handle';

describe('DataTrackHandle', () => {
  it('should parse handle raw inputs', () => {
    expect(DataTrackHandle.fromNumber(3)).toEqual(3);
    expect(() => DataTrackHandle.fromNumber(0)).toThrow('0x0 is a reserved value');
    expect(() => DataTrackHandle.fromNumber(9999999)).toThrow(
      'Value too large to be a valid track handle',
    );
  });
});

describe('DataTrackHandleAllocator', () => {
  it('should wrap around, skipping zero', () => {
    const allocator = new DataTrackHandleAllocator();
    allocator.value = 0xffff - 1;
    expect(allocator.get(() => false)).toEqual(0xffff);
    expect(allocator.get(() => false)).toEqual(1);
  });

  it('should skip handles in use', () => {
    const inUse = new Set([0xffff, 1]);
    const allocator = new DataTrackHandleAllocator();
    allocator.value = 0xffff - 1;
    expect(allocator.get((h) => inUse.has(h))).toEqual(2);
  });

  it('should be exhausted when all handles are in use', () => {
    const allocator = new DataTrackHandleAllocator();
    expect(allocator.get(() => true)).toBeNull();
  });
});
