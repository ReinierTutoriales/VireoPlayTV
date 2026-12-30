import { describe, expect, it } from 'vitest';
import { announcesJoinedAds, findStreamedAd, type MarkedBreak, readStreamedMedia, type StreamedVideo } from '../../modules/playback/streamed-ads.js';

const video = { id: 'requested00', length: 600 };
const one = { id: 'adAAAAAAAAA', length: 15.04 };
const two = { id: 'adBBBBBBBBB', length: 6 };
const middle = { passed: 0, atStart: false, start: 100, time: 101 };
const start = { passed: 0, atStart: true, start: 0, time: 1 };
/** The length found without a mark of the server. */
const streamedAdLength = (videos: StreamedVideo[], title: string, playing: string | null, at: Parameters<typeof findStreamedAd>[3]) =>
  findStreamedAd({ videos, breaks: [] }, title, playing, at)?.length;

describe('the videos a stream declares', () => {
  it('reads the list of the native filter, without the old ones', () => {
    const json = JSON.stringify({ requestsBlocked: 3, streamVideos: 'requested00:600000:20,old-_AAAAAA:9000:99999,adAAAAAAAAA:15040:0,+100000:30000:7,+300000:6000:1001,+200000:6000:99999' });
    expect(readStreamedMedia(json, 1000, 4000)).toEqual({ videos: [video, one], breaks: [{ start: 100, length: 30, early: false }, { start: 300, length: 6, early: true }] });
    for (const other of [undefined, '', '{', '[]', '{}', '{"streamVideos":7}', '{"streamVideos":"a:b:c,x,+:1:1,+a:2:3,+1:2"}']) {
      expect(readStreamedMedia(other, 1000, 4000)).toEqual({ videos: [], breaks: [] });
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
    expect(streamedAdLength([video, one], video.id, null, { extra: 15, ...middle, passed: 1 })).toBeUndefined();
  });

  it('takes several in stream order only from the start of the timeline', () => {
    const all = [one, two, video];
    expect(streamedAdLength(all, video.id, null, { extra: 21, ...start })).toBe(15.04);
    expect(streamedAdLength(all, video.id, null, { extra: 21, ...start, passed: 1 })).toBe(6);
    expect(streamedAdLength(all, video.id, null, { extra: 21, ...start, passed: 2 })).toBeUndefined();
    expect(streamedAdLength(all, video.id, null, { extra: 21, ...middle })).toBeUndefined();
  });

  it('does not take a long video for an ad', () => {
    expect(streamedAdLength([video, { id: 'other', length: 400 }], video.id, 'other', { extra: 400, ...middle })).toBeUndefined();
  });

  describe('the breaks the server marks', () => {
    const breaks: MarkedBreak[] = [{ start: 100, length: 30, early: false }, { start: 200, length: 15, early: false }];
    const [first, second] = [{ start: 100, length: 30 }, { start: 200, length: 15 }];
    const at = (time: number, seen: number | null = null, passed = 0, extra = 45, marks = breaks) =>
      findStreamedAd({ videos: [video], breaks: marks }, video.id, null, { extra, passed, atStart: false, start: seen, time });

    it('finds the one on screen, entered by a seek or not', () => {
      expect([at(110), at(100), at(129.9), at(207)]).toEqual([first, first, first, second]);
      expect([at(99.9), at(130), at(215)]).toEqual([undefined, undefined, undefined]);
      expect([at(101, 99), at(207, 130, 1)]).toEqual([first, second]);
    });

    it('does not use a mark away from the break, or longer than the time added', () => {
      expect([at(110, 90), at(125, 120)]).toEqual([undefined, undefined]);
      expect(at(110, null, 0, 15)).toBeUndefined();
    });

    it('uses one from before the title was opened only where the break was seen to begin', () => {
      const early = [{ start: 100, length: 30, early: true }];
      expect([at(110, null, 0, 45, early), at(101, 99, 0, 45, early)]).toEqual([undefined, first]);
    });

    it('takes the one that ends first when two are around this moment', () => {
      const both = [{ start: 95, length: 40, early: false }, ...breaks];
      expect(at(110, null, 0, 45, both)).toEqual(first);
    });

    it('takes them before the lengths of the videos', () => {
      const media = { videos: [video, { id: 'adAAAAAAAAA', length: 45 }], breaks };
      const now = { extra: 45, passed: 0, atStart: false, start: 100 };
      expect(findStreamedAd(media, video.id, null, { ...now, time: 101 })).toEqual(first);
      expect(findStreamedAd(media, video.id, null, { ...now, time: 131 })).toEqual({ length: 45 });
    });
  });

  it('knows a video announced with joined ads', () => {
    const response = (daiConfig: unknown) => announcesJoinedAds({ playerConfig: { daiConfig } });
    expect(response({ enableServerStitchedDai: true })).toBe(true);
    for (const other of [{ enableServerStitchedDai: true, daiType: 'DAI_TYPE_SS_DISABLED' }, { enableServerStitchedDai: 'true' },
      { sendSsdaiMissingAdBreakReasons: true }, null, undefined]) expect(response(other)).toBe(false);
    expect([announcesJoinedAds({}), announcesJoinedAds({ playerConfig: [] })]).toEqual([false, false]);
  });
});
