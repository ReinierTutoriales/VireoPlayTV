import { extractVideoIdFromElement, findCardTitleIn } from '../../modules/interface/clear-view-observer.js';
import { CHANNEL_ID, VIDEO_ID, isRecord } from '../validation/media-input.js';

const TILE = 'ytlr-tile-renderer, yt-lockup-view-model';
/** The page of the TV client that holds the channel's sections. */
const PAGE = 'ytlr-browse-renderer, #browse-page';
const SECTION = 'ytlr-shelf-renderer, ytlr-horizontal-list-renderer, ytlr-grid-renderer, section, [role="list"], [role="grid"]';

/** The watch page of the TV client; the browse page it was opened from can stay in the document. */
const WATCH_PAGE = 'ytlr-watch-default, ytlr-watch-page';

/**
 * How far playback goes on from a page: `channel` through the whole page, `list` and `row` along
 * the selected row. Home and search mix subjects in one row, so the client's related video follows.
 */
interface PageOrder {
  readonly kind: 'channel' | 'list' | 'row';
  readonly id: string;
}

function pageOrder(route: URL): PageOrder | null {
  const path = route.pathname.replace(/^\/tv\//, '/');
  const params = route.searchParams;
  const handle = /^\/@[^/]+(?=\/|$)/.exec(path)?.[0];
  if (handle) return { kind: 'channel', id: handle };
  if (path === '/playlist') return { kind: 'list', id: `VL${params.get('list') ?? ''}` };
  const id = /^\/(?:channel|browse)\/([^/]+)/.exec(path)?.[1] ??
    (path === '/channel' || path === '/browse' ? params.get('c') ?? params.get('browseId') ?? params.get('id') : null);
  if (!id || HOME.has(id)) return null;
  if (CHANNEL_ID.test(id)) return { kind: 'channel', id };
  return path.startsWith('/browse') ? { kind: id.startsWith('VL') ? 'list' : 'row', id } : null;
}

const HOME: ReadonlySet<string> = new Set(['FEtopics', 'FEwhat_to_watch', 'default']);

/** A card with a duration is one video; a collection or a mix has none. */
const DURATION = /\d:\d\d/;

/** List IDs of generated mixes start with this; they go on without end, through any channel. */
const isMix = (list: string): boolean => list.startsWith('RD');

/** Videos kept of one channel page. */
const LIMIT = 500;
/** Values read of the page's data in one pass; a channel page holds far fewer. */
const MAX_NODES = 60_000;
/** A route change this long after the action that caused it no longer belongs to it. */
const PENDING_MS = 15_000;
/** Autoplay after a playlist ends starts within the client's countdown. */
const LIST_END_MS = 60_000;
/** An Enter on the player's controls changes the video at once. */
const CONTROL_MS = 5_000;

export interface SequenceVideo {
  readonly videoId: string;
  readonly title?: string;
  /** The list a collection card opens, an album for example. */
  readonly playlistId?: string;
}

/** Renderer data the TV client keeps on its own list and tile elements (`__instance.props.data`). */
function clientData(element: Element): unknown {
  try {
    const instance = (element as { __instance?: unknown }).__instance;
    const props = isRecord(instance) ? instance['props'] : undefined;
    return isRecord(props) ? props['data'] : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown, ...path: readonly string[]): Record<string, unknown> | undefined {
  let current = value;
  for (const key of path) current = isRecord(current) ? current[key] : undefined;
  return isRecord(current) ? current : undefined;
}

function plainText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const runs = value['runs'];
  const text = value['simpleText'] ?? value['content'] ??
    (Array.isArray(runs) ? runs.map((run) => (isRecord(run) ? run['text'] : '')).join('') : undefined);
  return typeof text === 'string' && text.trim() ? text.trim().slice(0, 200) : undefined;
}

/** What a card says about its length: its duration, or its state such as live or not yet out. */
function timeStatus(renderer: unknown): (Record<string, unknown> | undefined)[] {
  const overlays = record(renderer, 'header', 'tileHeaderRenderer')?.['thumbnailOverlays'];
  return (Array.isArray(overlays) ? overlays : [])
    .map((overlay) => record(overlay, 'thumbnailOverlayTimeStatusRenderer'));
}

function hasDuration(renderer: unknown): boolean {
  return timeStatus(renderer).some((overlay) => DURATION.test(plainText(overlay?.['text']) ?? ''));
}

/** A live broadcast has no end to go on from: it plays when the viewer picks it, never as the next one. */
function isLive(renderer: unknown): boolean {
  return timeStatus(renderer).some((overlay) => overlay?.['style'] === 'LIVE');
}

/** The video a card's renderer opens; null for Shorts, collections, premieres not yet out and the rest. */
function cardVideo(renderer: unknown): SequenceVideo | null {
  const watch = record(renderer, 'onSelectCommand', 'watchEndpoint') ??
    record(renderer, 'rendererContext', 'commandContext', 'onTap', 'innertubeCommand', 'watchEndpoint');
  const videoId = watch?.['videoId'];
  if (typeof videoId !== 'string' || !VIDEO_ID.test(videoId)) return null;
  if (timeStatus(renderer).some((overlay) => overlay?.['style'] === 'UPCOMING')) return null;
  const title = plainText(record(renderer, 'metadata', 'tileMetadataRenderer', 'title')) ??
    plainText(record(renderer, 'metadata', 'lockupMetadataViewModel', 'title'));
  const playlistId = watch?.['playlistId'];
  // A song's card can name the list around it too, but it offers that song.
  const list = typeof playlistId === 'string' && playlistId && !hasDuration(renderer) && !isMix(playlistId) ? playlistId : null;
  return { videoId, ...(title ? { title } : {}), ...(list ? { playlistId: list } : {}) };
}

interface PageCards {
  readonly videos: readonly SequenceVideo[];
  /** How many videos come before the card whose data is `mark`; -1 when it is not there. */
  readonly markAt: number;
}

/** The video cards inside `data` that `accepts` takes, in the page's order, repeated ones included. */
function pageCards(data: unknown, accepts: (renderer: unknown) => boolean, mark?: unknown): PageCards {
  const videos: SequenceVideo[] = [];
  let markAt = -1;
  const stack: unknown[] = [data];
  for (let nodes = 0; stack.length > 0 && nodes < MAX_NODES && videos.length < 2 * LIMIT; nodes += 1) {
    const value = stack.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (markAt < 0 && value === mark) markAt = videos.length;
    const video = cardVideo(value);
    if (video) {
      if (accepts(value)) videos.push(video);
      continue;
    }
    const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return { videos, markAt };
}

/** Every video card inside `data` that `accepts` takes, once, in the page's order. */
function pageVideos(data: unknown, accepts: (renderer: unknown) => boolean = () => true): SequenceVideo[] {
  return unique(pageCards(data, accepts).videos);
}

/** Where the row is in the page: the place where most of its videos follow one another. */
function placeOfRow(videos: readonly SequenceVideo[], row: readonly SequenceVideo[]): number {
  let place = -1;
  let longest = 0;
  videos.forEach((_, start) => {
    let length = 0;
    while (length < row.length && videos[start + length]?.videoId === row[length]?.videoId) length += 1;
    if (length > longest) [place, longest] = [start, length];
  });
  return place;
}

/**
 * The page from the selected card on: its row, the sections under it, and then what is above it.
 * `candidates` are the places that can hold the page's data, the best one first.
 */
function pageFrom(candidates: readonly unknown[], row: RowOfVideos, selected: unknown): SequenceVideo[] {
  let unplaced: readonly SequenceVideo[] = [];
  for (const data of candidates) {
    const { videos, markAt } = pageCards(data, (renderer) => !isLive(renderer), selected);
    const place = markAt >= 0 ? markAt : placeOfRow(videos, row.onward);
    if (place >= 0) return [...videos.slice(place), ...videos.slice(0, place)];
    if (!unplaced.length) unplaced = videos;
  }
  return [...unplaced];
}

/**
 * The section's loaded items, in the client's order, and the selected one's place. The client
 * renders only the cards near the focus, so its data covers the whole row while the DOM does not.
 */
function loadedRow(section: Element, tile: Element, selected: string | null): RowOfVideos | null {
  const data = record(clientData(section));
  const items = data?.['items'] ?? data?.['contents'];
  if (!Array.isArray(items)) return null;
  const renderer = (item: unknown): unknown => (isRecord(item) ? Object.values(item)[0] : undefined);
  const own = clientData(tile);
  let start = own === undefined ? -1 : items.findIndex((item) => renderer(item) === own);
  if (start < 0 && selected) start = items.findIndex((item) => cardVideo(renderer(item))?.videoId === selected);
  if (start < 0) return null;
  const first = cardVideo(renderer(items[start]));
  if (first && selected && first.videoId !== selected) return null;
  const videos = (part: unknown[]): SequenceVideo[] => part
    .filter((item) => item === items[start] || !isLive(renderer(item)))
    .map((item) => cardVideo(renderer(item))).filter((video) => video !== null);
  return { chosen: first !== null, onward: videos(items.slice(start)), before: videos(items.slice(0, start)) };
}

interface RowOfVideos {
  /** False when the selected card is a collection: `onward` then starts after it. */
  readonly chosen: boolean;
  readonly onward: readonly SequenceVideo[];
  readonly before: readonly SequenceVideo[];
}

function renderedVideo(card: Element): SequenceVideo | null {
  const videoId = extractVideoIdFromElement(card);
  const title = videoId ? findCardTitleIn(card) : null;
  return videoId ? { videoId, ...(title ? { title } : {}) } : null;
}

/** Rendered cards from the selected one onward, in the client's order rather than recycled DOM order. */
function renderedRow(section: Element, tile: Element): RowOfVideos {
  let cards = [...section.querySelectorAll(TILE)]
    .filter((card) => (card.closest(SECTION) ?? card.parentElement) === section);
  const index = (card: Element): number => Number(/(?:^|\s)\S+-item-(\d+)(?:\s|$)/.exec(card.className)?.[1] ?? NaN);
  const indexed = cards.every((card) => Number.isInteger(index(card)));
  if (indexed) cards.sort((a, b) => index(a) - index(b));
  const start = cards.indexOf(tile);
  if (start < 0) return { chosen: false, onward: [], before: [] };
  cards = cards.slice(start);
  // A gap in the client's indexes is a card that is not rendered; the row stops before it.
  const gap = indexed ? cards.findIndex((card, i) => index(card) !== index(tile) + i) : -1;
  const videos = (gap < 0 ? cards : cards.slice(0, gap)).map(renderedVideo);
  return { chosen: videos[0] !== null, onward: videos.filter((video) => video !== null), before: [] };
}

/** The nearest ancestor that also holds another section, when the page element is not recognized. */
function nearestWithSiblings(section: Element): Element | null {
  for (let node = section.parentElement; node && node.tagName !== 'BODY'; node = node.parentElement) {
    if ([...node.querySelectorAll(SECTION)].some((other) => !other.contains(section) && !section.contains(other))) return node;
  }
  return null;
}

/**
 * Where the data of the channel page can be, to read later: each element from the page down to the
 * section, and last the sections the client has rendered.
 */
function pageSources(section: Element): unknown[] {
  const page = section.closest(PAGE) ?? nearestWithSiblings(section);
  if (!page) return [];
  const found: unknown[] = [];
  for (let node: Element | null = page; node && node !== section;) {
    const data = clientData(node);
    if (record(data)) found.push(data);
    node = [...node.children].find((child) => child.contains(section)) ?? null;
  }
  const sections = [...page.querySelectorAll(SECTION)].map(clientData).filter((data) => data !== undefined);
  return sections.length ? [...found, sections] : found;
}

/**
 * The videos the client suggests under the one on screen: the first row of its watch page. Empty
 * when the client has not built that row.
 */
export function suggestedVideos(doc: Document): SequenceVideo[] {
  for (const page of doc.querySelectorAll(WATCH_PAGE)) {
    for (const section of page.querySelectorAll(SECTION)) {
      const loaded = pageVideos(clientData(section));
      if (loaded.length) return loaded;
      const rendered = [...section.querySelectorAll(TILE)].map(renderedVideo).filter((video) => video !== null);
      if (rendered.length) return unique(rendered);
    }
  }
  return [];
}

/** The channel of a video, by its ID and by the name its cards show. */
export interface VideoChannel {
  readonly id: string | null;
  readonly name: string | null;
}

/** Values read of one card to find its channel; a card holds a few dozen. */
const MAX_CARD_NODES = 2000;

/** Whether the card's own data names the channel: a link to it, or its name on a line under the title. */
function isFrom(renderer: unknown, { id, name }: VideoChannel): boolean {
  const lines = record(renderer, 'metadata', 'tileMetadataRenderer')?.['lines'];
  const stack: { readonly value: unknown; readonly line: boolean }[] = [
    { value: renderer, line: false }, { value: lines, line: true }];
  for (let nodes = 0; stack.length > 0 && nodes < MAX_CARD_NODES; nodes += 1) {
    const { value, line } = stack.pop() as (typeof stack)[number];
    if (!isRecord(value) && !Array.isArray(value)) continue;
    if (isRecord(value) && ((id !== null && value['browseId'] === id) ||
        (line && name !== null && plainText(value) === name))) return true;
    for (const child of Object.values(value)) stack.push({ value: child, line });
  }
  return false;
}

/**
 * The videos of `channel` the client suggests under the one on screen, in its order and from any row
 * of its watch page. Only plain videos: a live stream or a mix has no end to go on from.
 */
export function suggestedFrom(doc: Document, channel: VideoChannel): SequenceVideo[] {
  const found: SequenceVideo[] = [];
  for (const page of doc.querySelectorAll(WATCH_PAGE)) {
    for (const section of page.querySelectorAll(SECTION)) {
      const data = clientData(section);
      if (record(data)) {
        found.push(...pageVideos(data, (renderer) => hasDuration(renderer) && isFrom(renderer, channel)));
        continue;
      }
      for (const tile of section.querySelectorAll(TILE)) {
        const named = [...tile.querySelectorAll('ytlr-line')].some((line) => line.textContent?.trim() === channel.name);
        const video = named && DURATION.test(tile.textContent ?? '') ? renderedVideo(tile) : null;
        if (video) found.push(video);
      }
    }
  }
  return unique(found);
}

/** Whether `target` is the player's own next button, by the icon in the client's data for it. */
export function isNextButton(target: Element | null): boolean {
  let node = target;
  for (let level = 0; node && level < 4; level += 1, node = node.parentElement) {
    const data = clientData(node);
    const icon = record(data, 'icon') ?? record(data, 'buttonRenderer', 'icon');
    if (icon) return icon['iconType'] === 'SKIP_NEXT';
  }
  return false;
}

/**
 * Keeps playback where a video was chosen: the selected row from that card on and, in a channel,
 * the rest of its page. It holds only what the client had already loaded, asks the network for
 * nothing, and ends when the viewer picks something else or everything has played. Once a channel's
 * page has played, `more` gives other videos of that channel the client offers.
 */
export class ChannelSequence {
  private active = false;
  /** The whole page follows the row, and playback stops after it. */
  private whole = false;
  /** The selected card is a video of the row, not a collection. */
  private chosen = false;
  /** The selected card is a generated mix, which the client then drives. */
  private mix = false;
  private videos: SequenceVideo[] = [];
  private position = 0;
  private readonly played = new Set<string>();
  /** Page data not read yet: most sequences never leave their row. */
  private sources: (() => readonly SequenceVideo[])[] = [];
  private pendingUntil = 0;
  /** The video this sequence asked for, until the route shows it. */
  private awaited: { readonly videoId: string; readonly from: string; readonly until: number } | null = null;
  /** A video outside the channel that plays between two of its videos. */
  private aside: string | null = null;
  /** The client's own playlist the selected card opened; the client drives it. */
  private list: string | null = null;
  private listEndedAt = 0;
  private readonly finishedLists = new Set<string>();
  private controlAt = 0;
  /** The channel a list page was opened from, to go on with once the list ends. */
  private origin: { readonly id: string; readonly videos: readonly SequenceVideo[]; readonly sources: readonly (() => readonly SequenceVideo[])[] } | null = null;

  public constructor(private readonly more: () => readonly SequenceVideo[] = () => []) {}

  public clear(): void {
    this.active = false;
    this.whole = false;
    this.chosen = false;
    this.mix = false;
    this.finishedLists.clear();
    this.videos = [];
    this.sources = [];
    this.played.clear();
    this.pendingUntil = 0;
    this.awaited = null;
    this.aside = null;
    this.list = null;
    this.listEndedAt = 0;
    this.controlAt = 0;
  }

  /** The viewer pressed OK or clicked on `target`. */
  public capture(route: URL, target: Element | null): void {
    const tile = target?.closest?.(TILE);
    const page = pageOrder(route);
    if (!page) {
      this.controlAt = tile ? 0 : Date.now();
      return;
    }
    this.clear();
    if (!tile || tile.closest('ytlr-overlay-panel-renderer')) return;
    const origin = page.kind === 'list' && this.origin?.id === page.id ? this.origin : null;
    this.origin = origin;
    const section = tile.closest(SECTION) ?? tile.parentElement;
    if (!section) return;
    const row = loadedRow(section, tile, extractVideoIdFromElement(tile)) ?? renderedRow(section, tile);
    this.videos = unique([...row.onward]);
    if (page.kind === 'channel') {
      const candidates = pageSources(section);
      const selected = clientData(tile);
      this.sources = [() => pageFrom(candidates, row, selected), () => row.before];
    } else if (origin) {
      this.sources = [() => row.before, () => origin.videos, ...origin.sources];
    }
    if (!this.videos.length && !this.sources.length) return;
    this.active = true;
    this.whole = page.kind === 'channel' || origin !== null;
    this.chosen = row.chosen;
    // A song's card can carry a hidden mix; only a card without a duration is the mix itself.
    this.mix = !DURATION.test(tile.textContent ?? '') && !hasDuration(clientData(tile));
    this.pendingUntil = Date.now() + PENDING_MS;
  }

  /** A playlist opened: only the one the selected card belongs to keeps the channel. */
  public notePlaylist(playlistId: string): void {
    if (!this.pendingUntil && playlistId !== this.list && (this.mix || !isMix(playlistId))) this.clear();
  }

  /** The list this sequence opened does not play: what follows it is next. */
  public leaveList(): void {
    if (this.list === null) return;
    this.finishedLists.add(this.list);
    this.list = null;
  }

  /**
   * FluxQueue plays this video first; the channel goes on after it. Told before the video opens,
   * because the route can change inside that call; the returned function takes it back.
   */
  public noteQueued(videoId: string): () => void {
    if (!this.active) return () => undefined;
    const earlier = this.aside;
    const wasPlayed = earlier === null || this.played.has(earlier);
    this.setAside(videoId);
    return () => {
      if (this.aside !== videoId) return;
      this.aside = earlier;
      if (earlier !== null && !wasPlayed) this.played.delete(earlier);
    };
  }

  /** Another video plays out of order. The one before it has played: the channel must not repeat it. */
  private setAside(videoId: string | null): void {
    if (this.aside !== null && this.aside !== videoId) this.played.add(this.aside);
    this.aside = videoId;
  }

  /**
   * Follows the video on screen. `left` says that the client went on by itself at the end of the
   * video before. Returns true when it left the channel that way, also after the channel's playlist
   * ran out: the caller then opens {@link next}.
   */
  public follow(route: URL, videoId: string | null, left = false): boolean {
    if (!this.active) return false;
    const now = Date.now();
    const pending = this.pendingUntil;
    this.pendingUntil = 0;
    if (!videoId || (pending && now > pending)) {
      const page = pending && now <= pending ? pageOrder(route) : null;
      const origin = page?.kind === 'list' && this.whole ? { id: page.id, videos: this.videos, sources: this.sources } : null;
      this.clear();
      if (origin) this.origin = origin;
      return false;
    }
    const awaited = this.awaited;
    if (awaited) {
      // The route still shows the video that ended until the client opens the next one.
      if (videoId === awaited.from && now <= awaited.until) return false;
      this.awaited = null;
    }
    if (videoId === this.aside) return false;
    const named = route.searchParams.get('list') ?? route.searchParams.get('playlistId');
    const list = named !== null && isMix(named) && !this.mix ? null : named;
    const at = this.videos.findIndex((video) => video.videoId === videoId);
    if (pending) {
      this.position = 0;
      if (!this.chosen || at !== 0) {
        // A collection plays as its own list; anything else is not what the card offered.
        if (list === null) {
          this.clear();
          return false;
        }
        this.position = -1;
      }
      this.list = list;
    }
    // Called for every media event: only a change of video says anything about the viewer.
    if (!pending && list === null && this.list === null && this.aside === null && at === this.position) return false;
    if (list !== null && list === this.list) {
      if (this.listEndedAt && !this.played.has(videoId)) this.listEndedAt = 0;
      this.played.add(videoId);
      return false;
    }
    const listEnded = this.listEndedAt > 0 && now - this.listEndedAt <= LIST_END_MS;
    const strayed = left && this.upcoming(1)[0]?.videoId !== videoId;
    const control = this.controlAt > 0 && now - this.controlAt <= CONTROL_MS;
    this.listEndedAt = 0;
    this.controlAt = 0;
    if (strayed || (listEnded && !control)) {
      this.leaveList();
      this.setAside(videoId);
      return true;
    }
    if (at >= 0 && list === null) {
      this.leaveList();
      this.setAside(null);
      // Back to an earlier video: the ones after it follow again, as in any list.
      for (const { videoId: later } of this.videos.slice(at + 1, this.position + 1)) this.played.delete(later);
      this.position = at;
      this.played.add(videoId);
    } else if (control && list === null) {
      // The player's own controls, for example its next button. The channel goes on afterwards.
      this.setAside(videoId);
    } else {
      this.clear();
    }
    return false;
  }

  /** Remote input: a playlist that ended no longer explains the next video. */
  public noteInput(): void {
    this.listEndedAt = 0;
  }

  /** The next videos of the channel, without the ones already played in this sequence. */
  public upcoming(count: number): SequenceVideo[] {
    if (!this.active || this.pendingUntil || (this.list !== null && this.aside === null)) return [];
    const found: SequenceVideo[] = [];
    for (let index = this.position + 1; found.length < count; index += 1) {
      if (index >= this.videos.length && !this.readPage()) break;
      const video = this.videos[index];
      if (video && !this.played.has(video.videoId) && video.videoId !== this.aside) found.push(video);
    }
    return found;
  }

  /** Opens the next video of the channel. A refused or missing one ends the sequence. */
  public next(from: string, open: (video: SequenceVideo) => boolean): boolean {
    if (this.aside !== null) {
      this.leaveList();
      this.played.add(this.aside);
    }
    const [video] = this.upcoming(1);
    if (!video) {
      this.clear();
      return false;
    }
    this.aside = null;
    this.position = this.videos.indexOf(video);
    this.played.add(video.videoId);
    this.awaited = { videoId: video.videoId, from, until: Date.now() + PENDING_MS };
    // An album plays whole, as the client opens it; one that already ended is not opened again.
    const list = video.playlistId !== undefined && !this.finishedLists.has(video.playlistId) ? video.playlistId : null;
    this.list = list;
    if (open({ videoId: video.videoId, ...(video.title ? { title: video.title } : {}), ...(list ? { playlistId: list } : {}) })) return true;
    this.clear();
    return false;
  }

  /** `videoId` ended. False leaves what follows to the client; true means this order decided. */
  public finish(videoId: string, open: (video: SequenceVideo) => boolean): boolean {
    if (!this.active || this.pendingUntil) return false;
    if (videoId !== this.aside) {
      if (this.list !== null) {
        this.listEndedAt = Date.now();
        return false;
      }
      if (this.videos[this.position]?.videoId !== videoId) return false;
    }
    // After a channel playback stops; after a row the client goes on with a related video.
    const whole = this.whole;
    return this.next(videoId, open) || whole;
  }

  /** Adds the rest of the page once, then what the client offers of the channel; false when nothing is new. */
  private readPage(): boolean {
    const before = this.videos.length;
    if (before >= LIMIT) return false;
    // Under a video from outside the channel the client offers something else.
    const add = (rest: readonly SequenceVideo[]): boolean => {
      this.videos = unique([...this.videos, ...rest]);
      return this.videos.length > before;
    };
    const { sources } = this;
    this.sources = [];
    // The page can hold nothing but the row.
    return add(sources.flatMap((source) => source())) || (this.whole && this.aside === null && add(this.more()));
  }
}

function unique(videos: readonly SequenceVideo[]): SequenceVideo[] {
  const byId = new Map<string, SequenceVideo>();
  for (const video of videos) {
    if (byId.size >= LIMIT) break;
    if (!byId.has(video.videoId)) byId.set(video.videoId, video);
  }
  return [...byId.values()];
}
