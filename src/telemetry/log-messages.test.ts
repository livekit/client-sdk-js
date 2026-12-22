/* eslint-disable no-template-curly-in-string -- the list below quotes template source text */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

/**
 * Telemetry exports the message text of the SDK's warn and error lines, and never the log context.
 * So a message must be a fixed template: text that the SDK wrote, with at most an SDK enum, a
 * counter or a server-assigned id filled in. An exception's text, an app's value (an identity, a
 * name, a payload) and anything a remote peer chooses belong in the context, which stays local.
 *
 * This test reads every warn/error call in the SDK source. A message that is a plain string
 * passes. A message that is built at run time must be listed below, after someone made sure that
 * what it fills in is one of the three kinds above.
 */
const REVIEWED: Record<string, string[]> = {
  'api/SignalClient.ts': [
    '`cannot send signal request before connected, type: ${message?.case}`',
    '`ping timeout triggered. last pong received at: ${new Date(Date.now() - this.pingTimeoutDuration! * 1000).toUTCString()}`',
  ],
  'room/CoreRoom.ts': [
    'msg', // a constant string, also the abort reason
    "`Tried to add a track for a participant, that's not present. Sid: ${participantSid}`",
    "`Tried to add a track whose 'sid' could not be found for a participant, that's not present. Sid: ${participantSid}`",
    "`Tried to add a track whose 'sid' could not be determined for a participant, that's not present. Sid: ${participantSid}, streamId: ${streamId}, trackId: ${trackId}`",
  ],
  'room/PCTransport.ts': [
    '`not able to set ${sd.type}, falling back to unmodified sdp`',
    '`unable to set ${sd.type}`',
  ],
  'room/RTCEngine.ts': [
    "`Couldn't connect to server, attempt ${this.joinAttempts} of ${this.maxJoinAttempts}`",
    '`missing track resolver for ${res.cid}`',
    '`DataChannel error on ${channelKind}`',
    '`Unknown DataChannel error on ${channelKind}`',
    "`publisher data channel '${DataChannelKind[kind]}' closed unexpectedly`",
    '`${connection} disconnected`',
    '`could not recover connection after ${this.reconnectAttempts} attempts, ${duration}ms. giving up`',
  ],
  'room/data-channel/LossyDataChannel.ts': [
    '`dropping lossy data channel messages, total dropped: ${this.dropCount}`',
  ],
  'room/data-stream/incoming/IncomingDataStreamManager.ts': [
    '`Data stream received with unknown compression type ${streamHeader.compression}, dropping...`',
    '`ignoring duplicate chunk ${index} (last processed: ${lastChunkIndex})`',
  ],
  'room/data-track/depacketizer.ts': [
    '`Data track frame ${oldestPartialFrameNumber} was interrupted by single-packet frame ${packet.header.frameNumber.value}, dropping.`',
    '`Data track partials full (max ${maxPartialFrames}), evicted oldest frame ${oldestPartialFrameNumber} to make room for new frame ${frameNumber}.`',
    '`Data track frame ${packetFrameNumber} received duplicate packet for sequence ${packet.header.sequence.value}, so replacing with newly received packet.`',
  ],
  'room/data-track/incoming/IncomingDataTrackManager.ts': [
    '`Unknown track ${sid}, cannot set pipeline options.`',
    '`ReadableStream subscribed to ${sid} was not started.`',
    '`Unknown track ${sid}, skipping cancel...`',
    '`Subscription for track ${sid} is not active, skipping cancel...`',
    '`Unknown track ${sid}`',
    '`Subscription for track ${sid} is not active`',
    '`Unexpected descriptor state in unSubscribeRequest, expected active, found ${descriptor.subscription?.type}`',
    '`Failed to close readable stream for track ${sid}`',
    '`Existing descriptor for track ${info.sid}`',
    '`Info mismatch for ${oldSid}, treating as new publication`',
    '`No subscription for ${sid}`',
    '`Unknown subscriber handle ${packet.header.trackHandle}`',
    '`Missing descriptor for track ${sid}`',
    '`Received packet for track ${sid} without active subscription`',
    "`Cannot send frame to subscribers: readable stream is full (desiredSize is ${controller.desiredSize}). To increase this threshold, set a higher 'options.highWaterMark' when calling .subscribe().`",
  ],
  'room/data-track/outgoing/OutgoingDataTrackManager.ts': [
    '`OutgoingDataTrackManager.handlePacketSendComplete: inFlightPacketCounter was decremented below 0 (got ${this.inFlightPacketCounter} - resetting to 0. Were more packets send than were emitted?`',
    '`No descriptor for ${handle}`',
    '`Track ${handle} not active`',
    '`Track ${handle} already active`',
    '`Republish failed for track ${handle}`',
  ],
  'room/participant/LocalParticipant.ts': [
    '`Could not update local audio track settings, missing publication for track ${track.sid}`',
    '`user has revoked access to ${track.source}`',
  ],
  'room/rpc/client/RpcClientManager.ts': [
    '`RPC data stream malformed: ${RpcRequestAttrs.RPC_REQUEST_ID} not set.`',
  ],
  'room/rpc/extension.ts': ['`Unknown rpcResponse.value.case: ${response.value.case}`'],
  'room/rpc/server/RpcServerManager.ts': [
    '`RPC data stream malformed: ${RpcRequestAttrs.RPC_REQUEST_ID} / ${RpcRequestAttrs.RPC_REQUEST_METHOD} / ${RpcRequestAttrs.RPC_REQUEST_RESPONSE_TIMEOUT_MS} / ${RpcRequestAttrs.RPC_REQUEST_VERSION} not set.`',
  ],
  'room/track/LocalVideoTrack.ts': ['`${codec} already added, skipping adding simulcast codec`'],
  'room/track/Track.ts': ["`could not playback ${hasAudio ? 'audio' : 'video'}`"],
  'room/data-track/extension.ts': [
    '`received PublishDataTrackResponse, but event.info was ${event.info}, so skipping.`',
    '`received UnPublishDataTrackResponse, but event.info was ${event.info}, so skipping.`',
  ],
};

/** The e2ee worker is another realm: nothing it logs reaches the capture. */
const SKIPPED = /\.test\.ts$|^e2ee\/worker\//;
const LOGGERS = /(^|\.)(log|logger|livekitLogger)$/i;

const flat = (text: string) =>
  text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/,? \)/g, ')');

test('every exported SDK warning is a fixed template: a message built at run time is a reviewed one', () => {
  const root = join(__dirname, '..');
  const found: Record<string, string[]> = {};
  for (const entry of readdirSync(root, { recursive: true }) as string[]) {
    const file = entry.split('\\').join('/');
    if (!file.endsWith('.ts') || SKIPPED.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(join(root, entry), 'utf8'), 99, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const target = node.expression.expression.getText(source);
        const message = node.arguments[0];
        const fixed =
          message && (ts.isStringLiteral(message) || ts.isNoSubstitutionTemplateLiteral(message));
        if ((method === 'warn' || method === 'error') && LOGGERS.test(target) && !fixed) {
          (found[file] ??= []).push(flat(message?.getText(source) ?? ''));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const reviewed = Object.fromEntries(
    Object.entries(REVIEWED).map(([file, messages]) => [file, messages.map(flat)]),
  );
  const unreviewed = Object.entries(found).flatMap(([file, messages]) =>
    messages.filter((m) => !reviewed[file]?.includes(m)).map((m) => `${file}: ${m}`),
  );
  expect(unreviewed).toEqual([]);
  // and no entry outlives its call site
  const stale = Object.entries(reviewed).flatMap(([file, messages]) =>
    messages.filter((m) => !found[file]?.includes(m)).map((m) => `${file}: ${m}`),
  );
  expect(stale).toEqual([]);
});
