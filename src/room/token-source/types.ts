import { RoomConfiguration, TokenSourceRequest, TokenSourceResponse } from '@livekit/protocol';
import type { JWTPayload } from 'jose';
import type { ValueToSnakeCase } from '../../utils/camelToSnakeCase';
// The below imports are being linked in tsdoc comments, so they have to be imported even if they
// aren't being used.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import type { TokenSourceCustom, TokenSourceEndpoint, TokenSourceLiteral } from './TokenSource';

export type TokenSourceRequestObject = Required<
  NonNullable<ConstructorParameters<typeof TokenSourceRequest>[0]>
>;
export type TokenSourceResponseObject = Required<
  NonNullable<ConstructorParameters<typeof TokenSourceResponse>[0]>
>;

/** The `TokenSource` request object sent to the server as part of fetching a configurable
 * `TokenSource` like {@link TokenSourceEndpoint}.
 *
 * Use this as a type for your request body if implementing a server endpoint in node.js.
 */
export type TokenSourceRequestPayload = ValueToSnakeCase<TokenSourceRequestObject>;

/** The `TokenSource` response object sent from the server as part of fetching a configurable
 * `TokenSource` like {@link TokenSourceEndpoint}.
 *
 * Use this as a type for your response body if implementing a server endpoint in node.js.
 */
export type TokenSourceResponsePayload = ValueToSnakeCase<TokenSourceResponseObject>;

/** The payload of a LiveKit JWT token. */
export type TokenPayload = JWTPayload & {
  name?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  video?: {
    room?: string;
    roomJoin?: boolean;
    canPublish?: boolean;
    canPublishData?: boolean;
    canSubscribe?: boolean;
  };
  roomConfig?: RoomConfigurationObject;
};
export type RoomConfigurationObject = NonNullable<
  ConstructorParameters<typeof RoomConfiguration>[0]
>;

/** Marks an instance of {@link TokenSourceFixed}. Registered with `Symbol.for`, so it is the same
 * value in every copy of this package loaded at runtime. */
export const TokenSourceFixedSymbol = Symbol.for('lk.token-source.fixed');

/** Marks an instance of {@link TokenSourceConfigurable}. Registered with `Symbol.for`, so it is the
 * same value in every copy of this package loaded at runtime. */
export const TokenSourceConfigurableSymbol = Symbol.for('lk.token-source.configurable');

function hasSymbol(value: unknown, symbol: symbol) {
  return (
    value !== null &&
    typeof value === 'object' &&
    'symbol' in value &&
    (value as { symbol: unknown }).symbol === symbol
  );
}

/** A Fixed TokenSource is a token source that takes no parameters and returns a completely
 * independently derived value on each fetch() call.
 *
 * The most common downstream implementer is {@link TokenSourceLiteral}.
 */
export abstract class TokenSourceFixed {
  /** Brands instances so {@link isTokenSourceFixed} can recognize them across package copies. */
  readonly symbol = TokenSourceFixedSymbol;

  abstract fetch(): Promise<TokenSourceResponseObject>;
}

export type TokenSourceFetchOptions = {
  roomName?: string;
  participantName?: string;
  participantIdentity?: string;
  participantMetadata?: string;
  participantAttributes?: { [key: string]: string };

  agentName?: string;
  agentMetadata?: string;
  deployment?: string;
  /** The durable agent thread (an `AT_` id) the dispatched agent's call reads and writes, set as
   * `RoomAgentDispatch.thread_id`. Leave unset for a call with no durable thread. */
  threadId?: string;
};

/** A Configurable TokenSource is a token source that takes a
 * {@link TokenSourceFetchOptions} object as input and returns a deterministic
 * {@link TokenSourceResponseObject} output based on the options specified.
 *
 * For example, if options.participantName is set, it should be expected that
 * all tokens that are generated will have participant name field set to the
 * provided value.
 *
 * A few common downstream implementers are {@link TokenSourceEndpoint}
 * and {@link TokenSourceCustom}.
 */
export abstract class TokenSourceConfigurable {
  /** Brands instances so {@link isTokenSourceConfigurable} can recognize them across package copies. */
  readonly symbol = TokenSourceConfigurableSymbol;

  abstract fetch(options: TokenSourceFetchOptions): Promise<TokenSourceResponseObject>;
  abstract fetch(
    options: TokenSourceFetchOptions,
    force?: boolean,
  ): Promise<TokenSourceResponseObject>;
}

/** A TokenSource is a mechanism for fetching credentials required to connect to a LiveKit Room. */
export type TokenSourceBase = TokenSourceFixed | TokenSourceConfigurable;

/** Reports whether `value` is a {@link TokenSourceFixed}.
 *
 * Prefer this to `instanceof TokenSourceFixed`: it also recognizes token sources created by a
 * different copy of `livekit-client` (for example, when a library depends on its own version), which
 * `instanceof` does not, since each copy has its own class. */
export function isTokenSourceFixed(value: unknown): value is TokenSourceFixed {
  // instanceof covers token sources built on base classes from before the symbol was added
  return hasSymbol(value, TokenSourceFixedSymbol) || value instanceof TokenSourceFixed;
}

/** Reports whether `value` is a {@link TokenSourceConfigurable}.
 *
 * Prefer this to `instanceof TokenSourceConfigurable`: it also recognizes token sources created by a
 * different copy of `livekit-client` (for example, when a library depends on its own version), which
 * `instanceof` does not, since each copy has its own class. */
export function isTokenSourceConfigurable(value: unknown): value is TokenSourceConfigurable {
  // instanceof covers token sources built on base classes from before the symbol was added
  return (
    hasSymbol(value, TokenSourceConfigurableSymbol) || value instanceof TokenSourceConfigurable
  );
}
