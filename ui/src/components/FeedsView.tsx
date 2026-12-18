import { Tooltip } from "@leonrjg/wilkes-reader";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Download, Edit2, Plus, RefreshCw, Square, Trash2, X } from "react-feather";
import type { BrowseRequest, CustomIntegrationConfig, Feed, FeedItem, OfferedFeed } from "../lib/types";
import { withMadeIntegration } from "../lib/integrations/maker";
import { api } from "../services";
import { configuredLibraryRoots } from "../lib/configuredRoots";
import { formatTimestampFullDate } from "../lib/dateFormatting";
import { confirmDialog } from "../lib/utils/dialog";
import { listingSource, useFeedsStore } from "../stores/useFeedsStore";
import { useToasts } from "./Toast";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useViewerStore } from "../stores/useViewerStore";
import CatalogueCandidate from "./CatalogueCandidate";
import IntegrationMaker, { madeForEditing, type MakerEditing } from "./IntegrationMaker";
import { PaneError } from "./PaneError";

const NO_INTEGRATIONS: CustomIntegrationConfig[] = [];

/** The custom integrations as saved. */
function useCustomIntegrations(): CustomIntegrationConfig[] {
  return useSettingsStore((s) => s.settings?.integrations.custom) ?? NO_INTEGRATIONS;
}

/** Whether this app can make an integration from a website: only the desktop
 *  app has a browser to pick a site's elements in. */
const canMake = () => typeof api.integrationMakerPick === "function";

/** Saves what the maker made under `id`, as the integrations settings would. */
async function saveMadeIntegration(id: string, manifest: string): Promise<void> {
  const { settings, refreshSettings, replaceSettings } = useSettingsStore.getState();
  const current = settings ?? (await refreshSettings());
  replaceSettings(
    await api.updateSettings({
      integrations: {
        ...current.integrations,
        custom: withMadeIntegration(current.integrations.custom ?? [], id, manifest),
      },
    }),
  );
}

/**
 * The feeds a workspace follows and the one inbox they fill.
 *
 * A feed watches a blog, a page of links or a provider's listing, and says
 * only what is new; an item comes into the library when it is imported from
 * here, or straight away when its feed's auto-import switch is on. Nothing in
 * the inbox is in the library yet.
 */
export default function FeedsView({ readOnly }: { readOnly: boolean }) {
  const load = useFeedsStore((s) => s.load);
  const feeds = useFeedsStore((s) => s.feeds);
  const error = useFeedsStore((s) => s.error);
  const refreshing = useFeedsStore((s) => s.refreshing);
  const refresh = useFeedsStore((s) => s.refresh);
  const stop = useFeedsStore((s) => s.stop);
  const [adding, setAdding] = useState(false);
  const [actionError, setActionError] = useState<Failed | null>(null);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (title: string, action: () => Promise<unknown>) => {
    try {
      setActionError(null);
      await action();
    } catch (failure) {
      console.error("feeds:", failure);
      setActionError({ title, detail: `${failure}` });
    }
  };

  return (
    <div className="flex flex-col gap-1.5 pt-2">
      <div className="flex items-center gap-1.5">
        {!readOnly && (
          <SmallButton onClick={() => setAdding(!adding)} pressed={adding} label="Add a feed">
            <Plus size={11} /> Add
          </SmallButton>
        )}
        {!readOnly && feeds.length > 0 && (
          refreshing ? (
            <SmallButton onClick={() => void act("The refresh could not be stopped", stop)} label="Stop refreshing">
              <Square size={10} /> Stop
            </SmallButton>
          ) : (
            <SmallButton onClick={() => void act("The feeds could not be refreshed", refresh)} label="Refresh every feed now">
              <RefreshCw size={11} /> Refresh now
            </SmallButton>
          )
        )}
      </div>
      {adding && <AddFeedForm onDone={() => setAdding(false)} />}
      {error !== null && <PaneError title="The feeds could not be read" detail={error} />}
      {actionError !== null && <PaneError {...actionError} onDismiss={() => setActionError(null)} />}
      {feeds.length === 0 ? (
        !adding && (
          <Hint>
            No feeds yet. Add a blog's address, or use “Follow” on a filtered listing to be told
            of what it adds.
          </Hint>
        )
      ) : (
        <>
          <FeedList readOnly={readOnly} />
          <Inbox readOnly={readOnly} />
        </>
      )}
    </div>
  );
}

/** A blog by its address: the feed itself, or a page whose feeds are looked
 *  up and, when it offers more than one, chosen among. */
function AddFeedForm({ onDone }: { onDone: () => void }) {
  const add = useFeedsStore((s) => s.add);
  const directory = useSettingsStore((s) => s.directory);
  const favorites = useSettingsStore((s) => s.favorites);
  const recentDirs = useSettingsStore((s) => s.recentDirs);
  const roots = useMemo(
    () => configuredLibraryRoots({ directory, favorites, recentDirs }),
    [directory, favorites, recentDirs],
  );
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [root, setRoot] = useState(directory || roots[0] || "");
  const [autoImport, setAutoImport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failed | null>(null);
  // The feeds the address offers, once looked up; null until then.
  const [offered, setOffered] = useState<OfferedFeed[] | null>(null);
  const [chosen, setChosen] = useState("");
  const custom = useCustomIntegrations();
  const [making, setMaking] = useState(false);

  if (roots.length === 0) {
    return <Hint>Choose a library directory first: a feed's posts are written into one.</Hint>;
  }

  return (
    <>
      <form
        className="flex flex-col gap-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-app)] p-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (url.trim() === "" || busy) return;
          setBusy(true);
          setFailure(null);
          const follow = (feedUrl: string) =>
            add({
              source: { kind: "syndication", url: feedUrl },
              name: name.trim() === "" ? null : name.trim(),
              root,
              auto_import: autoImport,
            }).then(onDone);
          const step =
            offered !== null
              ? follow(chosen)
              : api.feedDiscover(url.trim()).then((feeds) => {
                  if (feeds.length === 1) return follow(feeds[0].url);
                  setOffered(feeds);
                  setChosen(feeds[0].url);
                });
          step
            .catch((error) => setFailure({ title: "The feed could not be added", detail: `${error}` }))
            .finally(() => setBusy(false));
        }}
      >
        <input
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setOffered(null);
          }}
          placeholder="Blog or feed address"
          aria-label="Blog or feed address"
          autoFocus
          className="rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1.5 py-1 text-[11px] text-[var(--text-main)] outline-none"
        />
        {canMake() && (
          <p className="text-[10px] text-[var(--text-dim)]">
            A site with no feed:{" "}
            <button
              type="button"
              onClick={() => setMaking(true)}
              className="text-[var(--accent-blue)] hover:underline"
            >
              pick its listing's parts
            </button>{" "}
            to make an integration of it and follow that.
          </p>
        )}
        {offered !== null && (
          <fieldset className="flex flex-col gap-1 text-[10px]">
            <legend className="mb-0.5 text-[var(--text-dim)]">This page offers {offered.length} feeds</legend>
            {offered.map((feed) => (
              <label key={feed.url} className="flex items-start gap-1.5">
                <input
                  type="radio"
                  name="offered-feed"
                  value={feed.url}
                  checked={chosen === feed.url}
                  onChange={() => setChosen(feed.url)}
                  className="mt-0.5"
                />
                <span className="min-w-0">
                  <span className="text-[var(--text-main)]">{feed.title ?? feed.url}</span>
                  <span className="text-[var(--text-dim)]"> · {feed.entries} items</span>
                  <span className="block truncate text-[var(--text-dim)]">{feed.url}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Name (the feed's own when empty)"
          aria-label="Feed name"
          className="rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1.5 py-1 text-[11px] text-[var(--text-main)] outline-none"
        />
        {roots.length > 1 && (
          <label className="flex items-center gap-1.5 text-[10px] text-[var(--text-dim)]">
            Into
            <select
              value={root}
              onChange={(event) => setRoot(event.target.value)}
              aria-label="Library the feed writes into"
              className="min-w-0 flex-1 rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1 py-0.5 text-[10px] text-[var(--text-main)]"
            >
              {roots.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {candidate}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex items-center gap-1.5 text-[10px] text-[var(--text-dim)]">
          <input
            type="checkbox"
            checked={autoImport}
            onChange={(event) => setAutoImport(event.target.checked)}
          />
          Import new posts straight away
        </label>
        {failure !== null && <PaneError {...failure} />}
        <div className="flex justify-end gap-2 text-[10px]">
          <button type="button" onClick={onDone} className="text-[var(--text-dim)] hover:text-[var(--text-main)]">
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || url.trim() === ""}
            className="font-bold text-[var(--accent-blue)] hover:underline disabled:opacity-50"
          >
            {offered === null ? (busy ? "Looking…" : "Add feed") : busy ? "Adding…" : "Follow this feed"}
          </button>
        </div>
      </form>
      {making && (
        <IntegrationMaker
          takenIds={custom.map((config) => config.id)}
          saveLabel="Save and follow"
          onClose={() => setMaking(false)}
          onSave={async ({ id, manifest, draft }) => {
            await saveMadeIntegration(id, manifest);
            setMaking(false);
            // Saved whatever happens next: a feed that cannot be added is
            // said here, and the integration is in Settings to follow later.
            const term = draft.searchTerm.trim();
            setBusy(true);
            setFailure(null);
            add({
              source: listingSource(`custom:${id}`, term ? { query: term } : {}),
              name: name.trim() === "" ? null : name.trim(),
              root,
              auto_import: autoImport,
            })
              .then(onDone)
              .catch((error) =>
                setFailure({
                  title: `${draft.name} was saved as an integration, but could not be followed`,
                  detail: `${error}`,
                }),
              )
              .finally(() => setBusy(false));
          }}
        />
      )}
    </>
  );
}

function FeedList({ readOnly }: { readOnly: boolean }) {
  const feeds = useFeedsStore((s) => s.feeds);
  const filter = useFeedsStore((s) => s.filter);
  const setFilter = useFeedsStore((s) => s.setFilter);
  return (
    <div role="list" aria-label="Feeds" className="flex flex-col divide-y divide-[var(--border-main)]">
      {feeds.map((feed) => (
        <FeedRow
          key={feed.id}
          feed={feed}
          selected={filter === feed.id}
          onSelect={() => void setFilter(filter === feed.id ? null : feed.id)}
          readOnly={readOnly}
        />
      ))}
    </div>
  );
}

/** When something happened, in words: "3 h ago", or the date for anything
 *  older than a day. */
function ago(ms: number): string {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return formatTimestampFullDate(ms) ?? new Date(ms).toISOString().slice(0, 10);
}

function FeedRow({
  feed,
  selected,
  onSelect,
  readOnly,
}: {
  feed: Feed;
  selected: boolean;
  onSelect: () => void;
  readOnly: boolean;
}) {
  const update = useFeedsStore((s) => s.update);
  const remove = useFeedsStore((s) => s.remove);
  const [failure, setFailure] = useState<Failed | null>(null);
  const [moving, setMoving] = useState(false);
  const made = useMadeIntegration(feed);
  const [editing, setEditing] = useState<MakerEditing | null>(null);
  const status =
    feed.last_success_at_ms === null
      ? feed.last_attempt_at_ms === null
        ? "Not refreshed yet"
        : "Never refreshed successfully"
      : `Refreshed ${ago(feed.last_success_at_ms)}`;
  const pausedUntil =
    feed.retry_after_ms !== null && feed.retry_after_ms > Date.now() ? feed.retry_after_ms : null;

  return (
    <div role="listitem" className="flex flex-col gap-0.5 py-1.5 text-[10px] leading-snug">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={onSelect}
          aria-pressed={selected}
          aria-label={`Show ${feed.name}'s inbox`}
          className={`min-w-0 flex-1 truncate text-left text-[11px] font-bold ${
            selected ? "text-[var(--accent-blue)]" : "text-[var(--text-main)]"
          } hover:underline`}
        >
          {feed.name}
        </button>
        {feed.inbox_count > 0 && (
          <span className="shrink-0 rounded bg-[var(--bg-active)] px-1 tabular-nums text-[var(--text-main)]">
            {feed.inbox_count}
          </span>
        )}
        {!readOnly && (
          <>
            <Tooltip content="Import new items straight away, up to 20 a refresh">
              <label className="flex shrink-0 items-center gap-1 text-[var(--text-dim)]">
                <input
                  type="checkbox"
                  checked={feed.auto_import}
                  aria-label={`Auto-import ${feed.name}`}
                  onChange={(event) =>
                    void update(feed.id, { auto_import: event.target.checked }).catch((error) =>
                      setFailure({ title: "Auto-import could not be changed", detail: `${error}` }),
                    )
                  }
                />
                Auto
              </label>
            </Tooltip>
            {made && (
              <Tooltip content={`Edit ${made.name} in the integration maker`}>
                <button
                  type="button"
                  aria-label={`Edit ${made.name} in the maker`}
                  onClick={async () => {
                    setFailure(null);
                    try {
                      const opened = await madeForEditing(made.config, made.name, (manifest) =>
                        api.customIntegrationSummary(manifest),
                      );
                      if (typeof opened === "string") setFailure({ title: opened });
                      else if (opened) setEditing(opened);
                    } catch (error) {
                      setFailure({ title: `${made.name} could not be opened in the maker`, detail: `${error}` });
                    }
                  }}
                  className="shrink-0 text-[var(--text-dim)] hover:text-[var(--text-main)]"
                >
                  <Edit2 size={10} />
                </button>
              </Tooltip>
            )}
            <Tooltip content="Remove this feed">
              <button
                type="button"
                aria-label={`Remove ${feed.name}`}
                onClick={async () => {
                  if (!(await confirmDialog(`Stop following ${feed.name}? Its inbox is cleared.`))) return;
                  const deleteFiles = await confirmDialog(
                    `Also delete the files ${feed.name} imported, wherever they were put? Nothing else is touched.`,
                  );
                  await remove(feed.id, deleteFiles).catch((error) =>
                    setFailure({ title: `${feed.name} could not be removed`, detail: `${error}` }),
                  );
                }}
                className="shrink-0 text-[var(--text-dim)] hover:text-red-400"
              >
                <Trash2 size={11} />
              </button>
            </Tooltip>
          </>
        )}
      </div>
      <p className="text-[var(--text-dim)]">
        {status} · into{" "}
        {readOnly ? (
          <Tooltip content={`${feed.root}/${feed.folder}`}>
            <span>{feed.folder}</span>
          </Tooltip>
        ) : (
          <Tooltip content={`${feed.root}/${feed.folder} — change where new posts go`}>
            <button
              type="button"
              aria-label={`Change where ${feed.name} imports`}
              onClick={() => setMoving((open) => !open)}
              className="hover:text-[var(--text-main)] hover:underline"
            >
              {feed.folder}
            </button>
          </Tooltip>
        )}
        {pausedUntil !== null && ` · paused by the site until ${ago(pausedUntil).replace(" ago", "")}`}
      </p>
      {moving && <MoveFeedForm feed={feed} onDone={() => setMoving(false)} />}
      {feed.may_have_missed && (
        <p className="text-amber-500">
          Every item the last refresh found was new, so older ones may have been missed.
        </p>
      )}
      {feed.last_error !== null && <PaneError title="The last refresh failed" detail={feed.last_error} />}
      {failure !== null && <PaneError {...failure} onDismiss={() => setFailure(null)} />}
      {editing && made && (
        <IntegrationMaker
          takenIds={[]}
          editing={editing}
          onClose={() => setEditing(null)}
          onSave={async ({ id, manifest }) => {
            await saveMadeIntegration(id, manifest);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

/** The integration a feed follows when the maker made it, which it can open
 *  again: its saved config and what it is called. */
function useMadeIntegration(feed: Feed): { config: CustomIntegrationConfig; name: string } | null {
  const custom = useCustomIntegrations();
  const id =
    feed.source.kind === "listing" && feed.source.provider.startsWith("custom:")
      ? feed.source.provider.slice("custom:".length)
      : null;
  const config = id === null ? undefined : custom.find((candidate) => candidate.id === id);
  const [made, setMade] = useState<{ config: CustomIntegrationConfig; name: string } | null>(null);
  useEffect(() => {
    setMade(null);
    if (!config || !canMake()) return;
    let cancelled = false;
    api
      .customIntegrationSummary(config.manifest)
      .then((summary) => {
        if (!cancelled && summary.manifest?.maker) {
          setMade({ config, name: config.name?.trim() || summary.name || config.id });
        }
      })
      .catch((error) => console.error(`feeds: integration ${config.id} could not be read`, error));
    return () => {
      cancelled = true;
    };
  }, [config]);
  return made;
}

/** Where a feed's new imports go: a library of the workspace and a folder
 *  in it. What it imported before stays where it is. */
function MoveFeedForm({ feed, onDone }: { feed: Feed; onDone: () => void }) {
  const update = useFeedsStore((s) => s.update);
  const directory = useSettingsStore((s) => s.directory);
  const favorites = useSettingsStore((s) => s.favorites);
  const recentDirs = useSettingsStore((s) => s.recentDirs);
  const roots = useMemo(
    () => configuredLibraryRoots({ directory, favorites, recentDirs }),
    [directory, favorites, recentDirs],
  );
  // The feed's root is stored resolved; it is listed even when the
  // workspace names it another way.
  const choices = roots.includes(feed.root) ? roots : [feed.root, ...roots];
  const [root, setRoot] = useState(feed.root);
  const [folder, setFolder] = useState(feed.folder);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failed | null>(null);
  const unchanged = root === feed.root && folder.trim() === feed.folder;

  return (
    <form
      className="mt-1 flex flex-col gap-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-app)] p-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || unchanged || folder.trim() === "") return;
        setBusy(true);
        setFailure(null);
        update(feed.id, {
          ...(root !== feed.root ? { root } : {}),
          ...(folder.trim() !== feed.folder ? { folder: folder.trim() } : {}),
        })
          .then(onDone)
          .catch((error) => setFailure({ title: "The feed could not be moved", detail: `${error}` }))
          .finally(() => setBusy(false));
      }}
    >
      {choices.length > 1 && (
        <label className="flex items-center gap-1.5 text-[10px] text-[var(--text-dim)]">
          Into
          <select
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            aria-label={`Library ${feed.name} writes into`}
            className="min-w-0 flex-1 rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1 py-0.5 text-[10px] text-[var(--text-main)]"
          >
            {choices.map((candidate) => (
              <option key={candidate} value={candidate}>
                {candidate}
              </option>
            ))}
          </select>
        </label>
      )}
      <input
        value={folder}
        onChange={(event) => setFolder(event.target.value)}
        aria-label={`Folder ${feed.name} writes into`}
        className="rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1.5 py-1 text-[11px] text-[var(--text-main)] outline-none"
      />
      <p className="text-[var(--text-dim)]">New posts go here; those already imported stay where they are.</p>
      {failure !== null && <PaneError {...failure} />}
      <div className="flex justify-end gap-2 text-[10px]">
        <button type="button" onClick={onDone} className="text-[var(--text-dim)] hover:text-[var(--text-main)]">
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy || unchanged || folder.trim() === ""}
          className="font-bold text-[var(--accent-blue)] hover:underline disabled:opacity-50"
        >
          Save
        </button>
      </div>
    </form>
  );
}

function Inbox({ readOnly }: { readOnly: boolean }) {
  const items = useFeedsStore((s) => s.items);
  const feeds = useFeedsStore((s) => s.feeds);
  const filter = useFeedsStore((s) => s.filter);
  const inboxTotal = useFeedsStore((s) => s.inboxTotal);
  const more = useFeedsStore((s) => s.more);
  const loadMore = useFeedsStore((s) => s.loadMore);
  const setFilter = useFeedsStore((s) => s.setFilter);
  const filtered = feeds.find((feed) => feed.id === filter);

  return (
    <section aria-label="Inbox" className="flex flex-col">
      <h4 className="mt-2 flex items-baseline gap-1.5 border-b border-[var(--border-strong)] pb-1 text-[10px] font-bold uppercase tracking-wider text-[var(--text-main)]">
        Inbox
        <span className="font-normal normal-case tracking-normal text-[var(--text-muted)]">
          {filtered ? `${filtered.name} · ${filtered.inbox_count}` : inboxTotal}
        </span>
        {filtered && (
          <button
            type="button"
            onClick={() => void setFilter(null)}
            aria-label="Show every feed's inbox"
            className="ml-auto font-normal normal-case tracking-normal text-[var(--text-dim)] hover:text-[var(--text-main)]"
          >
            All feeds
          </button>
        )}
      </h4>
      {items.length === 0 ? (
        <Hint>Nothing waiting. New items appear here when the feeds refresh.</Hint>
      ) : (
        <div className="divide-y divide-[var(--border-main)]">
          {items.map((item) => (
            <InboxRow
              key={item.id}
              item={item}
              feedName={feeds.find((feed) => feed.id === item.feed_id)?.name ?? ""}
              readOnly={readOnly}
            />
          ))}
        </div>
      )}
      {more && (
        <button
          type="button"
          onClick={() => void loadMore()}
          className="mt-1.5 self-start rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--text-dim)] hover:text-[var(--text-main)]"
        >
          Load more
        </button>
      )}
    </section>
  );
}

/** When an item is from: the date its source gave, or — never a guess — when
 *  Wilkes first saw it. Unbreakable, so a wrapped line does not split it
 *  into "7" and "Dec 2026". */
function itemDate(item: FeedItem): string {
  const date =
    item.published !== null
      ? (formatTimestampFullDate(Date.parse(item.published)) ?? item.published.slice(0, 10))
      : `first seen ${formatTimestampFullDate(item.first_seen_at_ms) ?? ""}`.trim();
  return date.replace(/ /g, "\u00a0");
}

function InboxRow({ item, feedName, readOnly }: { item: FeedItem; feedName: string; readOnly: boolean }) {
  const importItem = useFeedsStore((s) => s.importItem);
  const dismiss = useFeedsStore((s) => s.dismiss);
  const importing = useFeedsStore((s) => s.importing[item.id] === true);
  const openFile = useViewerStore((s) => s.openFile);
  const [failure, setFailure] = useState<Failed | null>(
    item.last_error === null ? null : { title: "This post could not be imported", detail: item.last_error },
  );
  const title = item.work.title ?? item.link;
  // A picture that could not be fetched is the one failure the user can
  // choose to go past.
  const missingPicture = failure?.detail?.includes("the picture ") === true;

  const run = (allowMissingImages: boolean) => {
    setFailure(null);
    importItem(item.id, allowMissingImages).catch((error) =>
      setFailure({ title: "This post could not be imported", detail: `${error}` }),
    );
  };

  const actions: ReactNode = readOnly ? undefined : (
    <>
      {!item.preview_only && (
        <Tooltip content="Import into the feed's folder">
          <button
            type="button"
            aria-label={`Import ${title}`}
            disabled={importing}
            onClick={() => run(false)}
            className="flex h-[26px] w-[26px] items-center justify-center rounded border border-[var(--border-main)] bg-[var(--bg-app)] text-[var(--text-main)] transition-colors hover:bg-[var(--bg-active)] disabled:opacity-50"
          >
            {importing ? (
              <span
                aria-label="Importing"
                className="h-[11px] w-[11px] animate-spin rounded-full border border-current border-t-transparent"
              />
            ) : (
              <Download size={12} />
            )}
          </button>
        </Tooltip>
      )}
      <Tooltip content="Dismiss: it will not come back">
        <button
          type="button"
          aria-label={`Dismiss ${title}`}
          disabled={importing}
          onClick={() =>
            void dismiss(item.id).catch((error) =>
              setFailure({ title: "This post could not be dismissed", detail: `${error}` }),
            )
          }
          className="flex h-[26px] w-[22px] items-center justify-center rounded text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)] disabled:opacity-50"
        >
          <X size={12} />
        </button>
      </Tooltip>
    </>
  );

  return (
    <div>
      <CatalogueCandidate
        provider={`feed:${item.feed_id}`}
        work={item.work}
        source={[feedName, itemDate(item)].filter(Boolean).join(" · ")}
        refinable={false}
        actions={actions}
      />
      {(item.preview_only || item.held || item.imported_path !== null || failure !== null) && (
        <div className="flex flex-col gap-0.5 pb-1.5 text-[10px] leading-snug">
          {item.preview_only && (
            <p className="text-amber-500">
              Preview only: the page shows the start of a paid post, so it is not imported.
            </p>
          )}
          {item.held && <p className="text-[var(--text-dim)]">Already in the library.</p>}
          {item.imported_path !== null && (
            <button
              type="button"
              onClick={() => openFile(item.imported_path!)}
              className="self-start text-[var(--accent-blue)] hover:underline"
            >
              Open the imported file
            </button>
          )}
          {failure !== null && (
            <PaneError
              {...failure}
              action={missingPicture && !readOnly ? { label: "Import without it", onClick: () => run(true) } : undefined}
            />
          )}
        </div>
      )}
    </div>
  );
}

function SmallButton({
  children,
  onClick,
  label,
  pressed,
}: {
  children: ReactNode;
  onClick: () => void;
  label: string;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={pressed}
      className="inline-flex items-center gap-1 rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)]"
    >
      {children}
    </button>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="py-1.5 text-[10px] leading-snug text-[var(--text-muted)]">{children}</p>;
}

/** What a feed action could not do, and why, as `PaneError` shows it. */
interface Failed {
  title: string;
  detail?: string;
}

/**
 * Follow what is on screen: a provider's listing, or its answer to a keyword,
 * read again at every refresh — newest first where the provider can sort so,
 * otherwise whole. What it adds lands in Feeds, and is written under the
 * current directory.
 */
export function FollowButton({
  provider,
  name,
  request,
}: {
  provider: string;
  name: string;
  request: BrowseRequest;
}) {
  const add = useFeedsStore((s) => s.add);
  const directory = useSettingsStore((s) => s.directory);
  const { addToast } = useToasts();
  const [busy, setBusy] = useState(false);
  if (directory === "") return null;
  return (
    <Tooltip content={`Be told in Feeds of what ${name} adds here`}>
      <button
        type="button"
        disabled={busy}
        aria-label={`Follow ${name}`}
        onClick={() => {
          setBusy(true);
          add({ source: listingSource(provider, request), root: directory })
            .then((feed) => addToast(`Following ${feed.name}. New works will appear in Feeds.`, { type: "info" }))
            .catch((error) => addToast(`Could not follow ${name}: ${error}`, { type: "error" }))
            .finally(() => setBusy(false));
        }}
        className="ml-auto font-normal normal-case tracking-normal text-[var(--accent-blue)] hover:underline disabled:opacity-50"
      >
        {busy ? "Following…" : "Follow"}
      </button>
    </Tooltip>
  );
}
