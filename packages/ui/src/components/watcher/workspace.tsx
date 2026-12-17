"use client";

import {
  Activity,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  Clock3,
  Hash,
  LoaderCircle,
  LockKeyhole,
  MessageCircle,
  MessagesSquare,
  Pause,
  Play,
  Plus,
  Radio,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { RoutinesPanel } from "../routines/routines-panel.js";
import type {
  WatcherAction,
  WatcherView,
  WatcherWorkspaceProps,
} from "./types.js";

const tabs = [
  { name: "Watcher", icon: MessageCircle },
  { name: "Routines", icon: Clock3 },
  { name: "Activity", icon: Activity },
] as const;

type Page = (typeof tabs)[number]["name"];
const time = (ts: string) =>
  new Date(Number(ts) * 1000).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
function Mark() {
  return (
    <span className="ww-mark" aria-hidden="true">
      <Radio size={21} strokeWidth={2.3} />
    </span>
  );
}

function SlackLab({
  view,
  busy,
  send,
  close,
}: {
  view: WatcherView;
  busy: boolean;
  send: (action: WatcherAction) => Promise<boolean>;
  close: () => void;
}) {
  const [channel, pick] = useState(view.channels[0]?.id);
  const [highlight, focus] = useState<string>();
  const [text, write] = useState("");
  const [access, toggle] = useState(false);
  const feed = useRef<HTMLDivElement>(null);
  const selected = view.channels.find((c) => c.id === channel);
  const rows = view.activity.filter((row) => row.channel === channel);
  const example = "User invitation blocked by domain policy.";
  const last = rows.at(-1)?.id;
  useEffect(() => {
    if (!feed.current || !last) return;
    if (highlight) {
      const selected = Array.from(feed.current.children).find(
        (row) => row.getAttribute("data-row") === highlight,
      );
      if (selected) {
        selected.scrollIntoView?.({ block: "center" });
        return;
      }
    }
    feed.current.scrollTop = feed.current.scrollHeight;
  }, [last, highlight]);
  return (
    <aside className="ww-lab" aria-label="Slack preview">
      <header>
        <MessagesSquare size={18} />
        <strong>Slack preview</strong>
        <button type="button" title="Close preview" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <p className="ww-hint">
        Test messages stay in this workspace. Nothing is sent to Slack.
      </p>
      <div className="ww-channels">
        {view.channels.map((c) => (
          <button
            type="button"
            key={c.id}
            aria-pressed={channel === c.id}
            onClick={() => {
              focus(undefined);
              pick(c.id);
            }}
          >
            {c.id.startsWith("D") ? (
              <LockKeyhole size={12} />
            ) : (
              <Hash size={13} />
            )}
            {c.name}
            {!c.allowed && <LockKeyhole size={12} />}
            {view.activity.some(
              (r) => r.channel === c.id && r.kind === "notification",
            ) && <i />}
          </button>
        ))}
      </div>
      <div className="ww-feed" ref={feed}>
        {!selected?.allowed ? (
          <p>Channel access is off for {view.name}.</p>
        ) : rows.length === 0 ? (
          <p>No messages in this channel yet.</p>
        ) : (
          rows.map((row) => {
            const match =
              row.kind === "notification" && row.text.includes("/archives/");
            const original = match
              ? view.activity.find(
                  (r) =>
                    r.kind === "message" &&
                    row.text.includes(
                      `/archives/${r.channel}/p${r.ts.replace(".", "")}`,
                    ),
                )
              : undefined;
            return (
              <article
                className="ww-item"
                data-row={row.id}
                data-focused={row.id === highlight}
                key={row.id}
              >
                {match ? (
                  <Mark />
                ) : (
                  <span className="ww-avatar">
                    {row.kind !== "message" ? "W" : "S"}
                  </span>
                )}
                <div>
                  <strong>
                    {match
                      ? "Watcher"
                      : row.kind !== "message"
                        ? "Watchtower"
                        : "Sample"}
                  </strong>{" "}
                  <small>{time(row.ts)}</small>
                  <p>{match ? "A message matched your watch." : row.text}</p>
                  {original && (
                    <button
                      className="ww-link"
                      type="button"
                      onClick={() => {
                        focus(original.id);
                        pick(original.channel);
                      }}
                    >
                      View original <ArrowUpRight size={13} />
                    </button>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>
      {selected?.allowed && !selected.id.startsWith("D") && (
        <form
          className="ww-post"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim())
              void send({ action: "post", channel: selected.id, text }).then(
                (ok) => {
                  if (ok) write("");
                },
              );
          }}
        >
          <button
            type="button"
            className="ww-link"
            disabled={busy}
            onClick={() => write(example)}
          >
            Use a blocked invite example
          </button>
          <div className="ww-box">
            <textarea
              rows={2}
              aria-label="Sample message"
              placeholder={`Add a sample to #${selected.name}`}
              value={text}
              onChange={(e) => write(e.currentTarget.value)}
              maxLength={2000}
            />
            <button
              type="submit"
              className="ww-send"
              disabled={busy || !text.trim()}
              aria-label="Add sample"
            >
              <ArrowUp size={16} />
            </button>
          </div>
        </form>
      )}
      <div className="ww-perms">
        <button
          type="button"
          aria-expanded={access}
          onClick={() => toggle(!access)}
        >
          <ShieldCheck size={16} />
          Test channel access <ChevronDown size={16} />
        </button>
        {access &&
          view.channels
            .filter((c) => !c.id.startsWith("D"))
            .map((c) => (
              <label key={c.id}>
                #{c.name}
                <input
                  type="checkbox"
                  checked={c.allowed}
                  disabled={busy}
                  onChange={(e) =>
                    void send({
                      action: "access",
                      channel: c.id,
                      allowed: e.currentTarget.checked,
                    })
                  }
                />
              </label>
            ))}
      </div>
    </aside>
  );
}

/** A member's private view of Watcher requests. The host owns identity and transport. */
export function WatcherWorkspace({
  view,
  title,
  examples,
  profiles,
  onAction,
  onProfile,
}: WatcherWorkspaceProps) {
  const [page, select] = useState<Page>("Watcher");
  const [thread, open] = useState<string>();
  const [draft, write] = useState("");
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const [preview, show] = useState(
    () => typeof window !== "undefined" && window.innerWidth >= 1080,
  );
  const feed = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const current = view.threads.find((t) => t.id === thread);
  const routines = view.snapshot.routines;
  const related = routines.filter(
    (r) => r.threadId === thread && ["active", "paused"].includes(r.status),
  );
  const activity = routines
    .flatMap((r) => r.runs.map((run) => ({ routine: r, run })))
    .sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt));
  const recent = current?.turns.at(-1)?.id;
  const channelName = (id: string) =>
    id.startsWith("D")
      ? "My DM"
      : `#${view.channels.find((c) => c.id === id)?.name ?? id}`;
  const guided = related[0];
  useEffect(() => {
    if (feed.current && (recent || busy))
      feed.current.scrollTop = feed.current.scrollHeight;
  }, [recent, busy]);

  async function send(command: WatcherAction) {
    if (busy) return false;
    setIssue("");
    setBusy(true);
    try {
      const next = await onAction(command);
      if (command.action === "ask") {
        open(command.thread ?? next.threads[0]?.id);
        write("");
      }
      return true;
    } catch (error) {
      setIssue(
        error instanceof Error
          ? error.message
          : "Could not complete that request.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  function choose(next: Page) {
    select(next);
    setIssue("");
  }
  function ask() {
    if (draft.trim() && !busy)
      void send({ action: "ask", text: draft.trim(), thread });
  }
  const composer = (
    <form
      className="ww-composer"
      onSubmit={(e) => {
        e.preventDefault();
        ask();
      }}
    >
      <div className="ww-box">
        <textarea
          ref={input}
          aria-label="Ask Watcher"
          value={draft}
          rows={2}
          maxLength={5000}
          placeholder={
            current
              ? "Reply in this thread…"
              : "What would you like me to watch?"
          }
          disabled={busy}
          onChange={(e) => write(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              ask();
            }
          }}
        />
        <footer>
          <span>
            <LockKeyhole size={13} /> Only you
          </span>
          <button
            type="submit"
            className="ww-send"
            aria-label="Send request"
            disabled={busy || !draft.trim()}
          >
            {busy ? (
              <LoaderCircle className="ww-spin" size={16} />
            ) : (
              <ArrowUp size={19} />
            )}
          </button>
        </footer>
      </div>
    </form>
  );
  return (
    <section className="wk-watcher" aria-label={title}>
      <header className="ww-top">
        <div className="ww-brand">
          <Mark />
          {title}
        </div>
        {view.sample && <span className="ww-badge">Local test</span>}
        <div className="ww-spacer" />
        {view.sample && (
          <button
            className="ww-toggle"
            type="button"
            aria-pressed={preview}
            onClick={() => show(!preview)}
          >
            <MessagesSquare size={16} /> Slack preview
          </button>
        )}
        {view.sample && profiles && onProfile && (
          <label className="ww-profile">
            <span className="ww-avatar">{view.name.slice(0, 1)}</span>
            <select
              aria-label="Test as"
              disabled={busy}
              value={profiles.find((p) => p.name === view.name)?.id}
              onChange={(e) => onProfile(e.currentTarget.value)}
            >
              {profiles.map((person) => (
                <option value={person.id} key={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
            <ChevronDown size={13} />
          </label>
        )}
      </header>
      {view.threads.length > 0 && (
        <select
          className="ww-threads-mobile"
          value={thread ?? ""}
          aria-label="Choose thread"
          onChange={(e) => {
            open(e.currentTarget.value || undefined);
            choose("Watcher");
            write("");
          }}
        >
          <option value="">New thread</option>
          {view.threads.map((t) => (
            <option value={t.id} key={t.id}>
              {t.turns[0]?.prompt.slice(0, 70)}
            </option>
          ))}
        </select>
      )}
      <div className="ww-body">
        <nav className="ww-side" aria-label="Workspace">
          {tabs.map(({ name, icon: Icon }) => (
            <button
              type="button"
              key={name}
              aria-current={page === name ? "page" : undefined}
              onClick={() => choose(name)}
            >
              <Icon size={16} />
              {name}
              {name === "Routines" && (
                <small>
                  {routines.filter((r) => r.status === "active").length}
                </small>
              )}
            </button>
          ))}
          <div className="ww-history">
            <header>
              Threads
              <button
                type="button"
                title="New thread"
                disabled={busy}
                onClick={() => {
                  open(undefined);
                  write("");
                  choose("Watcher");
                }}
              >
                <Plus size={16} />
              </button>
            </header>
            {view.threads.length === 0 ? (
              <p>Your requests will appear here.</p>
            ) : (
              view.threads.map((t) => (
                <button
                  type="button"
                  key={t.id}
                  aria-current={
                    page === "Watcher" && thread === t.id ? "true" : undefined
                  }
                  disabled={busy}
                  onClick={() => {
                    open(t.id);
                    write("");
                    choose("Watcher");
                  }}
                >
                  {t.turns[0]?.prompt}
                </button>
              ))
            )}
          </div>
          <div className="ww-foot">
            <i /> {view.sample ? "Simulated Slack" : "Connected"}
          </div>
        </nav>
        <section className="ww-main">
          {issue && (
            <div role="alert" className="ww-error">
              {issue}
            </div>
          )}
          {page === "Watcher" && (
            <>
              <div className="ww-toolbar">
                <Hash size={17} />
                <strong>watcher</strong>
                <span>Private replies</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    open(undefined);
                    write("");
                    input.current?.focus();
                  }}
                >
                  <Plus size={15} /> New thread
                </button>
              </div>
              {current ? (
                <>
                  <div className="ww-thread" ref={feed}>
                    {current.turns.map((t) => (
                      <div key={t.id}>
                        <p className="ww-user">{t.prompt}</p>
                        <div className="ww-answer">
                          <Mark />
                          <div>
                            <strong>Watcher</strong>
                            <p>{t.reply}</p>
                            {t.decision === "pending" ? (
                              <div className="ww-btns">
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    void send({
                                      action: "decide",
                                      event: t.id,
                                      accept: true,
                                    })
                                  }
                                >
                                  Start watch
                                </button>
                                <button
                                  disabled={busy}
                                  type="button"
                                  onClick={() =>
                                    void send({
                                      action: "decide",
                                      event: t.id,
                                      accept: false,
                                    })
                                  }
                                >
                                  Dismiss
                                </button>
                              </div>
                            ) : (
                              t.decision && (
                                <small>
                                  <Check size={12} /> {t.decision}
                                </small>
                              )
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                    {busy && (
                      <p role="status">
                        <LoaderCircle className="ww-spin" size={15} /> Working…
                      </p>
                    )}
                  </div>
                  {view.sample &&
                    guided?.route &&
                    guided.status === "active" && (
                      <div className="ww-guide" role="status">
                        {guided.runs.length === 0 ? (
                          <span>
                            Add a sample in{" "}
                            <b>{channelName(guided.route.source)}</b> and choose{" "}
                            <b>Check now</b>. Matches appear in{" "}
                            <b>{channelName(guided.route.destination)}</b>.
                          </span>
                        ) : (
                          <span>
                            Last check · <b>{guided.runs[0]?.status}</b> · Look
                            in <b>{channelName(guided.route.destination)}</b>{" "}
                            for matches.
                          </span>
                        )}
                      </div>
                    )}
                  {related.map((r) => (
                    <div className="ww-now" key={r.id}>
                      <strong>{r.name}</strong>
                      <span>Every {r.everyMinutes}m</span>
                      {(
                        [
                          "run",
                          r.status === "paused" ? "resume" : "pause",
                          "stop",
                        ] as const
                      ).map((action) => (
                        <button
                          key={action}
                          type="button"
                          disabled={
                            busy || (action === "run" && r.status === "paused")
                          }
                          onClick={() =>
                            void send({
                              action: "routine",
                              command: {
                                action,
                                id: r.id,
                                revision: r.revision,
                              },
                            })
                          }
                        >
                          {action === "run" ? (
                            <Play size={12} />
                          ) : action === "pause" ? (
                            <Pause size={12} />
                          ) : action === "stop" ? (
                            <Square size={12} />
                          ) : null}
                          {action === "run" ? "Check now" : action}
                        </button>
                      ))}
                    </div>
                  ))}
                  {composer}
                </>
              ) : (
                <div className="ww-home">
                  <div className="ww-intro">
                    <div className="ww-emblem">
                      <Radio size={35} strokeWidth={1.9} />
                    </div>
                    <h1>What should I watch, {view.name}?</h1>
                    <p>
                      Describe a check in your own words. I’ll ask for any
                      missing details.
                    </p>
                  </div>
                  {composer}
                  <div className="ww-examples">
                    {examples.map((example) => (
                      <button
                        key={example}
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          write(example);
                          input.current?.focus();
                        }}
                      >
                        <ArrowUpRight size={15} />
                        {example}
                      </button>
                    ))}
                  </div>
                  {view.sample && (
                    <small className="ww-note">
                      Use sample data only. Requests go to the connected model.
                    </small>
                  )}
                </div>
              )}
            </>
          )}
          {page === "Routines" && (
            <div className="ww-panel">
              <RoutinesPanel
                snapshot={view.snapshot}
                channelName={channelName}
                onCommand={async (command) => {
                  if (!(await send({ action: "routine", command })))
                    throw new Error("Could not update this routine.");
                }}
              />
            </div>
          )}
          {page === "Activity" && (
            <div className="ww-panel">
              <h2>Activity</h2>
              {!activity.length ? (
                <p>Run a check to see its results here.</p>
              ) : (
                activity.map(({ run, routine }) => (
                  <article key={run.id} className="ww-log">
                    <header>
                      <strong>{routine.name}</strong>
                      <span>{run.status}</span>
                    </header>
                    <small>{new Date(run.createdAt).toLocaleString()}</small>
                    {routine.route ? (
                      <p>
                        #
                        {view.channels.find(
                          (c) => c.id === routine.route?.source,
                        )?.name ?? routine.route.source}{" "}
                        →{" "}
                        {view.channels.find(
                          (c) => c.id === routine.route?.destination,
                        )?.name ?? "Private DM"}{" "}
                        · {routine.route.topic}
                      </p>
                    ) : (
                      run.summary && <p>{run.summary}</p>
                    )}
                  </article>
                ))
              )}
            </div>
          )}
        </section>
        {preview && view.sample && (
          <SlackLab
            view={view}
            busy={busy}
            send={send}
            close={() => show(false)}
          />
        )}
      </div>
    </section>
  );
}
