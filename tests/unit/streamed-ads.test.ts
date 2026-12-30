import { describe, expect, it } from 'vitest';
import { readStreamedVideos, streamedAdLength } from '../../modules/playback/streamed-ads.js';

const video = { id: 'requested00', length: 600 };
const one = { id: 'adAAAAAAAAA', length: 15.04 };
const two = { id: 'adBBBBBBBBB', length: 6 };
const middle = { passed: 0, atStart: false };
const start = { passed: 0, atStart: true };

describe('the videos a stream declares', () => {
  it('reads the list of the native filter, without the old ones', () => {
    const json = JSON.stringify({ requestsBlocked: 3, streamVideos: 'requested00:600000:20,old-_AAAAAA:9000:99999,adAAAAAAAAA:15040:0' });
    expect(readStreamedVideos(json, 5000)).toEqual([video, one]);
    for (const other of [undefined, '', '{', '[]', '{}', '{"streamVideos":7}', '{"streamVideos":"a:b:c,x"}']) {
      expect(readStreamedVideos(other, 5000)).toEqual([]);
    }
  });

  it('takes the ad the player names', () => {
    expect(streamedAdLength([video, one, two], video.id, two.id, { extra: 21, ...middle })).toBe(6);
    // Not in the stream, or longer than all the timeline has beyond the video.
    expect(streamedAdLength([video, one], video.id, two.id, { extra: 15, ...middle })).toBeUndefined();
    expect(streamedAdLength([video, one], video.id, one.id, { extra: 6, ...middle })).toBeUndefined();
  });

  it('takes the only ad when it accounts for all the time added', () => {
    for (const playing of [null, video.id]) {
      expect(streamedAdLength([video, one], video.id, playing, { extra: 15, ...middle })).toBe(15.04);
      expect(streamedAdLength([video, one], video.id, playing, { extra: 21, ...middle })).toBeUndefined();
      expect(streamedAdLength([video], video.id, playing, { extra: 15, ...middle })).toBeUndefined();
    }
    expect(streamedAdLength([video, one], video.id, null, { extra: 15, passed: 1, atStart: false })).toBeUndefined();
  });

  it('takes several in stream order only from the start of the timeline', () => {
    const all = [one, two, video];
    expect(streamedAdLength(all, video.id, null, { extra: 21, ...start })).toBe(15.04);
    expect(streamedAdLength(all, video.id, null, { extra: 21, passed: 1, atStart: true })).toBe(6);
    expect(streamedAdLength(all, video.id, null, { extra: 21, passed: 2, atStart: true })).toBeUndefined();
    expect(streamedAdLength(all, video.id, null, { extra: 21, ...middle })).toBeUndefined();
  });

  it('does not take a long video for an ad', () => {
    expect(streamedAdLength([video, { id: 'other', length: 400 }], video.id, 'other', { extra: 400, ...middle })).toBeUndefined();
  });
});
