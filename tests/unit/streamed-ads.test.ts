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
  const open = (openMs: number, recent: string[] = []) => ({ id: 'requested00', openMs, recent: [...recent, 'requested00'] });
  const read = (streamVideos: string, openMs = 1000, recent: string[] = []) =>
    readStreamedMedia(JSON.stringify({ requestsBlocked: 3, streamVideos }), open(openMs, recent));
  const nothing = { videos: [], breaks: [] };

  it('reads what the stream of the title brought, whatever its age, and nothing of others', () => {
    expect(read('requested00:600000:20:a1,adAAAAAAAAA:15040:99999:a1,+100000:30000:7:a1,other-_AAAA:9000:3:b2,+0:9000:3:b2,media000000:0:3:a1'))
      .toEqual({ videos: [video, one], breaks: [{ start: 100, length: 30 }] });
    for (const other of [undefined, '', '{', '[]', '{}', '{"streamVideos":7}', '{"streamVideos":"a:b:c,x,+:1:1:1,+a:2:3:1,+1:2,requested00:1:2"}']) {
      expect(readStreamedMedia(other, open(1000))).toEqual(nothing);
    }
  });

  it('uses nothing until the title was seen in a stream, by its media or its description', () => {
    expect(read('adAAAAAAAAA:15040:0:a1,+0:15000:0:a1')).toEqual(nothing);
    expect(read('requested00:600000:9000:a1,+0:15000:0:a1')).toEqual(nothing);
    expect(read('requested00:0:0:a1,+0:15000:0:a1')).toEqual({ videos: [], breaks: [{ start: 0, length: 15 }] });
  });

  it('bounds a forecast by a shorter cue in either arrival order and keeps the next ad', () => {
    for (const marks of ['+100000:5000:0:a,=100000:15000:0:a', '=100000:15000:0:a,+100000:5000:0:a']) {
      const media = read('requested00:0:0:a,' + marks + ',=115000:6000:0:a');
      const at = (time: number) => findStreamedAd(media, video.id, null, { ...middle, extra: 30, time });
      expect(at(101)).toMatchObject({ start: 100, length: 5 });
      expect(at(106)).toBeUndefined();
      expect(at(115)).toMatchObject({ start: 115, length: 6 });
    }
  });

  it('keeps the next placement at a shared millisecond boundary', () => {
    const media = read('requested00:0:0:a,+1100:5200:0:a,=6300:6000:0:a');
    const segment = read('requested00:0:0:a,+1100:5200:0:a,!requested00:6300:6000:0:a');
    for (const source of [media, segment]) {
      expect(findStreamedAd(source, video.id, null, { ...middle, extra: 15, time: 9 })).toMatchObject({ start: 6.3, length: 6 });
    }
  });

  it('binds EMSG to this title and stream without extending a shorter cue', () => {
    const list = 'requested00:0:20:a,!requested00:100000:15000:0:a';
    expect(read(list).breaks).toEqual([{ start: 100, length: 15, exact: true }]);
    expect(read(list + ',+100000:5000:0:a').breaks).toEqual([{ start: 100, length: 5 }]);
    for (const other of [list.replace('!requested00', '!another'), list + 'b', list.replace(':15000:0:', ':15000:9000:'), list.replaceAll(':a', ':0')]) {
      expect(read(other).breaks).toEqual([]);
    }
  });

  it('takes the last stream of a title played twice', () => {
    expect(read('requested00:600000:3000:a1,+0:30000:3000:a1,requested00:600000:200:b2,+0:15000:200:b2').breaks)
      .toEqual([{ start: 0, length: 15 }]);
  });

  it.each([['with the streams told apart', 'a1', 'b2'], ['without', '0', '0']])(
    'takes nothing of the video before, %s', (_, before, now) => {
      const at = { extra: 30, passed: 0, atStart: true, start: 0, time: 1 };
      const find = (list: string) => findStreamedAd(read(list, 3000, ['videoA00001', 'shortA00001']), video.id, null, at);
      const old = `videoA00001:600000:3200:${before}`;
      const title = `requested00:600000:200:${now}`;
      // An old mark beside the new one, an old mark alone, and a short video before this one.
      expect(find(`${old},${title},+0:30000:3200:${before},+0:15000:200:${now}`)).toEqual(now === '0' ? undefined : { start: 0, length: 15 });
      expect(find(`${old},${title},+0:30000:3200:${before}`)).toBeUndefined();
      expect(find(`shortA00001:30000:200:${before},${title}`)).toBeUndefined();
    });

  it('requires the player to name the ad on an anonymous stream even with matching totals', () => {
    const media = read('requested00:600000:200:0,+0:15040:100:0,adAAAAAAAAA:15040:100:0');
    const at = { ...start, extra: 15 };
    expect(findStreamedAd(media, video.id, null, at)).toBeUndefined();
    expect(findStreamedAd(media, video.id, one.id, at)?.length).toBe(one.length);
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
    const breaks: MarkedBreak[] = [{ start: 100, length: 30 }, { start: 200, length: 15 }];
    const [first, second] = [{ start: 100, length: 30 }, { start: 200, length: 15 }];
    const at = (time: number, seen: number | null = null, passed = 0, extra = 45, marks = breaks) =>
      findStreamedAd({ videos: [video], breaks: marks }, video.id, null, { extra, passed, atStart: false, start: seen, time });

    it('finds the one on screen, entered by a seek or not', () => {
      expect([at(110), at(100), at(129.9), at(207)]).toEqual([first, first, first, second]);
      expect([at(99.9), at(130), at(215)]).toEqual([undefined, undefined, undefined]);
      expect([at(101, 99), at(207, 130, 1)]).toEqual([first, undefined]);
      expect(at(201, 199, 1)).toEqual(second);
    });

    it('does not use a mark away from the break, or longer than the time added', () => {
      expect([at(110, 90), at(125, 120)]).toEqual([undefined, undefined]);
      expect(at(110, null, 0, 15)).toBeUndefined();
    });

    it('goes on with an ad whose segments kept arriving after the first jump', () => {
      const grown = [{ start: 100, length: 25, exact: true }];
      expect(at(111, 110, 1, 45, grown)).toEqual(grown[0]);
      // Its clock is that of the media, so it holds too when the first ad was not told.
      expect(at(111, 106, 0, 45, grown)).toEqual(grown[0]);
      // A break mark away from where the ads began needs one of them to have been right before.
      expect(at(111, 106)).toBeUndefined();
      expect(findStreamedAd({ videos: [], breaks: [{ start: 100, length: 25 }] }, video.id, null,
        { extra: 45, passed: 1, atStart: false, start: 106, time: 111, marked: true })).toEqual({ start: 100, length: 25 });
    });

    it('takes the one that ends first when two are around this moment', () => {
      const both = [{ start: 95, length: 40 }, ...breaks];
      expect(at(110, null, 0, 45, both)).toEqual(first);
    });

    it('takes them before the lengths of the videos', () => {
      const media = { videos: [video, { id: 'adAAAAAAAAA', length: 45 }], breaks };
      const now = { extra: 45, passed: 0, atStart: false, start: 100 };
      expect(findStreamedAd(media, video.id, null, { ...now, time: 101 })).toEqual(first);
      expect(findStreamedAd(media, video.id, null, { ...now, time: 131 })).toEqual({ length: 45, id: 'adAAAAAAAAA' });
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
