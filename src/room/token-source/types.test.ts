import { describe, expect, it } from 'vitest';
import { TokenSource } from './TokenSource';
import {
  TokenSourceConfigurable,
  TokenSourceConfigurableSymbol,
  TokenSourceFixed,
  TokenSourceFixedSymbol,
  isTokenSourceConfigurable,
  isTokenSourceFixed,
} from './types';

const RESPONSE = { serverUrl: 'wss://localhost:7000', participantToken: 'token' };

describe('isTokenSourceFixed / isTokenSourceConfigurable', () => {
  it('recognizes the built-in token sources', () => {
    const literal = TokenSource.literal(RESPONSE);
    expect(isTokenSourceFixed(literal)).toBe(true);
    expect(isTokenSourceConfigurable(literal)).toBe(false);

    for (const configurable of [
      TokenSource.custom(async () => RESPONSE),
      TokenSource.endpoint('https://example.com/token'),
      TokenSource.sandboxTokenServer('sandbox-id'),
    ]) {
      expect(isTokenSourceConfigurable(configurable)).toBe(true);
      expect(isTokenSourceFixed(configurable)).toBe(false);
    }
  });

  it('recognizes user subclasses of the base classes', () => {
    class MyFixed extends TokenSourceFixed {
      async fetch() {
        return RESPONSE;
      }
    }
    class MyConfigurable extends TokenSourceConfigurable {
      async fetch() {
        return RESPONSE;
      }
    }
    expect(isTokenSourceFixed(new MyFixed())).toBe(true);
    expect(isTokenSourceConfigurable(new MyConfigurable())).toBe(true);
  });

  it('recognizes token sources from another copy of the package by their symbol', () => {
    // Symbol.for returns the same symbol in every copy of the package, but the classes differ
    const fromOtherCopy = (symbol: symbol) => ({ symbol, fetch: async () => RESPONSE });
    expect(Symbol.for('lk.token-source.fixed')).toBe(TokenSourceFixedSymbol);
    expect(Symbol.for('lk.token-source.configurable')).toBe(TokenSourceConfigurableSymbol);

    expect(isTokenSourceFixed(fromOtherCopy(TokenSourceFixedSymbol))).toBe(true);
    expect(isTokenSourceConfigurable(fromOtherCopy(TokenSourceFixedSymbol))).toBe(false);
    expect(isTokenSourceConfigurable(fromOtherCopy(TokenSourceConfigurableSymbol))).toBe(true);
    expect(isTokenSourceFixed(fromOtherCopy(TokenSourceConfigurableSymbol))).toBe(false);
  });

  it('falls back to instanceof for instances without the symbol', () => {
    // as built on a base class from a release before the symbol was added
    const fixed = TokenSource.literal(RESPONSE);
    const configurable = TokenSource.custom(async () => RESPONSE);
    Object.defineProperty(fixed, 'symbol', { value: undefined });
    Object.defineProperty(configurable, 'symbol', { value: undefined });

    expect(isTokenSourceFixed(fixed)).toBe(true);
    expect(isTokenSourceConfigurable(configurable)).toBe(true);
  });

  it('rejects values that are not token sources', () => {
    for (const value of [
      null,
      undefined,
      'token',
      42,
      {},
      { symbol: Symbol('lk.token-source.fixed') },
      { fetch: async () => RESPONSE },
    ]) {
      expect(isTokenSourceFixed(value)).toBe(false);
      expect(isTokenSourceConfigurable(value)).toBe(false);
    }
  });
});
