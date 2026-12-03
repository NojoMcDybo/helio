import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { METRIC, clock, delta, dur, fmt } from "./metrics";
import { localDay } from "./chart";
import { BandChart, Dm, RangeRail } from "./viz";
import { HUE, arrow, bounds, distance, hm, interest, isOff, reach, word, type G, type Item } from "./today-data";
import { Eb } from "./today-ui";

// Verlauf › Woche: eine Kalenderwoche gegen die eigenen Wochen davor (week.rs). Oben Schlaf und Bewegung als Hauptanzeigen mit den
// sieben Tagen, dann was sich verschoben hat, die Tage der Woche und alle Werte. Nur beschreibend, kein Gesamtwert.
type WItem = Item & { sum: boolean; n: number; full: boolean; prev: number | null; days: (number | null)[] };
type Raw = Omit<WItem, "day" | "src" | "quality" | "series" | "value"> & { value: number; weeks: (number | null)[] };
type View = { monday: string | null; running: boolean; prev: string | null; next: string | null; items: Raw[] };

const WD = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const GROUPS: [G, string][] = [["sleep", "Schlaf"], ["heart", "Herz und Erholung"], ["move", "Bewegung"], ["food", "Ernährung"], ["body", "Körper"]];
const date = (day: string, add = 0) => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + add);
  return d;
};
const dm = (d: Date) => d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" });
/// Kalenderwoche nach ISO 8601: sie gehört zum Jahr ihres Donnerstags
const kw = (monday: string) => {
  const th = date(monday, 3);
  return Math.floor((Date.UTC(th.getFullYear(), th.getMonth(), th.getDate()) - Date.UTC(th.getFullYear(), 0, 1)) / 864e5 / 7) + 1;
};
const groupOf = (k: string) => { const g = METRIC.get(k)?.g; return (g && g in HUE ? g : "body") as G; };

const said = (it: WItem) => {
  if (!it.full) return it.sum && it.n >= 6 ? "Zwischenstand, die Woche läuft noch" : `Nur ${it.n} von 7 Tagen erfasst`;
  if (!it.usual) return "Noch keine 8 Wochen zum Vergleich";
  return isOff(it) ? `${word(it)} als in deinen üblichen Wochen · ${distance(it, it.value! - it.usual.median)} ${it.value! > it.usual.median ? "über" : "unter"} dem Median` : "Wie in deinen üblichen Wochen";
};
const vsPrev = (it: WItem) => {
  if (!it.full || it.prev == null) return "";
  const d = delta(it.key, it.value! - it.prev);
  return d.slice(1) === delta(it.key, 0).slice(1) ? "wie in der Vorwoche" : `${d} zur Vorwoche`;
};

/// Sieben Tage als Balken, gestrichelt der Schnitt der erfassten Tage
function Days({ it, tick, label }: { it: WItem; tick: (v: number) => string; label: string }) {
  const vals = it.days.filter((v): v is number => v != null);
  if (!vals.length) return null;
  const top = Math.max(...vals) * 1.08 || 1, avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return (
    <div className="wdays" role="img" aria-label={`${label}: ${it.days.map((v, i) => `${WD[i]} ${v == null ? "ohne Wert" : tick(v)}`).join(", ")}`}>
      <s style={{ bottom: `calc(18px + (100% - 36px) * ${avg / top})` }} />
      {it.days.map((v, i) => (
        <div key={i}>
          <span><em>{v != null ? tick(v) : "–"}</em><i style={{ height: v != null ? `calc((100% - 16px) * ${v / top})` : 0 }} /></span>
          <small>{WD[i]}</small>
        </div>
      ))}
    </div>
  );
}

function Hero({ it, g, title, big, bigLabel, unit, tick, extra }: { it: WItem; g: G; title: string; big: string; bigLabel: string; unit: string; tick: (v: number) => string; extra?: React.ReactNode }) {
  return (
    <div className="week-hero" data-light={Math.max(0.35, interest(it))} data-lc={HUE[g]} data-g={g}>
      <Eb g={g} right={`${it.n} von 7 Tagen`}>{title}</Eb>
      <div className="num"><Dm text={big} h={50} label={bigLabel} /><span className="u">{unit}<i className="ar">{arrow(it)}</i></span></div>
      <div className="lead2">{said(it)}</div>
      <div className="sub">{vsPrev(it) || " "}</div>
      <Days it={it} tick={tick} label={title} />
      {extra}
    </div>
  );
}

function WeekRow({ it }: { it: WItem }) {
  const m = METRIC.get(it.key)!, u = it.usual, [lo, hi] = bounds(it);
  return (
    <div className="mrow" title={`${m.label}${u ? `, üblich ${m.show(u.lo)} bis ${m.show(u.hi)} je Woche` : ""}`}>
      <small>{m.label}{it.sum ? " (Summe)" : ""}</small>
      <b>{m.show(it.value!)}<i className="ar">{arrow(it)}</i></b>
      <RangeRail min={lo} max={hi} value={it.value} lo={u?.lo} hi={u?.hi} label={`${m.label}: ${m.show(it.value!)}, ${said(it)}`} />
      <small className="wprev">{vsPrev(it)}</small>
    </div>
  );
}

function Shifted({ it }: { it: WItem }) {
  const m = METRIC.get(it.key)!, g = groupOf(it.key), [num, ...unit] = m.show(it.value!).split(" ");
  return (
    <div className="lg story static" data-g={g} data-r="40" data-e="30" data-m="0.05" data-light={interest(it) * 0.8} data-lc={HUE[g]}>
      <Eb g={g}>{m.label}</Eb>
      <div className="story-top"><Dm text={num} h={34} label={m.show(it.value!)} /><span className="u">{unit.join(" ")}<i className="ar">{arrow(it)}</i></span></div>
      <div className="sub">{said(it)}</div>
      <BandChart mini label={`${m.label}, letzte 12 Wochen mit üblichem Bereich`} series={it.series} lo={it.usual?.lo} hi={it.usual?.hi} />
      <div className="sub">letzte 12 Wochen{vsPrev(it) && ` · ${vsPrev(it)}`}</div>
    </div>
  );
}

/// Einzelne Tage, die herausstechen: längste und kürzeste Nacht, spätestes Einschlafen, meiste Schritte
function Moments({ by }: { by: (k: string) => WItem | undefined }) {
  const pick = (title: string, key: string, show: (v: number) => string, sign: 1 | -1) => {
    const days = by(key)?.days.map((v, i) => [v, i] as const).filter((x): x is readonly [number, number] => x[0] != null) ?? [];
    if (days.length < 2) return null;
    const [v, i] = days.reduce((a, b) => ((b[0] - a[0]) * sign > 0 ? b : a));
    return <div key={title}><small>{title}</small><b>{show(v)}</b><small>{WD[i]}</small></div>;
  };
  const list = [pick("Längste Nacht", "sleep_min", dur, 1), pick("Kürzeste Nacht", "sleep_min", dur, -1), pick("Spätestes Einschlafen", "onset", clock, 1), pick("Meiste Schritte", "steps", (v) => fmt(v), 1)].filter(Boolean);
  if (!list.length) return null;
  return (
    <section className="s12 sec">
      <Eb g="sleep" right="Die Nacht gehört zum Tag des Aufwachens">Tage der Woche</Eb>
      <div className="stats moments">{list}</div>
    </section>
  );
}

export function Week() {
  const [pick, setPick] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const [rev, setRev] = useState(0);
  useEffect(() => {
    const un = listen<unknown>("health", (e) => { if (e.payload) setRev((r) => r + 1); });
    return () => void un.then((f) => f());
  }, []);
  useEffect(() => {
    let live = true;
    invoke<View>("week_view", { today: localDay(), monday: pick })
      .then((v) => { if (live) { setView(v); setError(""); } })
      .catch((e) => live && setError(String(e)));
    return () => { live = false; };
  }, [pick, rev]);

  if (!view || !view.monday) {
    return <p className="fine" role={error ? "alert" : undefined}>{error || (view ? "Noch keine Wochen. Sobald Apple-Health-Werte da sind (Seite Quellen), erscheinen sie hier." : "Lädt …")}</p>;
  }
  const monday = view.monday;
  const items: WItem[] = view.items.map(({ weeks, ...i }) => ({ ...i, day: monday, src: null, quality: 2, series: weeks }));
  const by = (k: string) => items.find((i) => i.key === k);
  const sleep = by("sleep_min"), steps = by("steps");
  const off = items.filter(isOff).sort((a, b) => reach(b) - reach(a));
  const shifted = off.filter((i) => i.key !== "sleep_min" && i.key !== "steps").slice(0, 3);
  const head = off.length
    ? `${off.length} ${off.length === 1 ? "Wert" : "Werte"} außerhalb deiner üblichen Wochen: ${off.slice(0, 3).map((i) => `${METRIC.get(i.key)!.label} ${word(i)}`).join(", ")}${off.length > 3 ? " …" : ""}`
    : view.running ? "Die Woche läuft noch" : items.some((i) => i.full && i.usual) ? "Eine Woche im üblichen Bereich" : "Noch zu wenig für einen Vergleich";
  const nr = ["workout_n", "workout_min", "trimp"].map(by).filter((i): i is WItem => !!i);

  return (
    <section className="week" aria-label="Woche">
      <div className="week-head">
        <div className="day-nav">
          <button className="n-btn" aria-label="Woche davor" disabled={!view.prev} onClick={() => setPick(view.prev)}>‹</button>
          <b aria-live="polite">KW {kw(monday)} · {dm(date(monday))} – {dm(date(monday, 6))}{date(monday, 6).getFullYear()}</b>
          <button className="n-btn" aria-label="Woche danach" disabled={!view.next} onClick={() => setPick(view.next)}>›</button>
        </div>
        <p>{head}{view.running && off.length > 0 ? " (läuft noch)" : ""}</p>
      </div>
      {error && <p className="fine warn" role="alert">{error}</p>}
      {!items.length && <p className="fine">Für diese Woche liegen keine Werte vor.</p>}

      {(sleep || steps) && (
        <div className="week-heroes" key={monday}>
          {sleep && <Hero it={sleep} g="sleep" title="Schlaf" big={hm(sleep.value!)} bigLabel={dur(sleep.value!)} unit="Stunden je Nacht" tick={hm} />}
          {steps && (
            <Hero it={steps} g="move" title="Bewegung" big={fmt(steps.value!)} bigLabel={`${fmt(steps.value!)} Schritte`} unit="Schritte je Tag" tick={(v) => (v >= 1000 ? `${fmt(v / 1000, 1)}k` : fmt(v))}
              extra={nr.length > 0 && <div className="stats pad-t">{nr.map((i) => <div key={i.key}><small>{METRIC.get(i.key)!.label}</small><b>{METRIC.get(i.key)!.show(i.value!)}<i className="ar">{arrow(i)}</i></b></div>)}</div>} />
          )}
        </div>
      )}

      <div className="sections">
        {shifted.length > 0 && (
          <section className="s12">
            <Eb g="heart">Verschoben</Eb>
            <div className="stories">{shifted.map((it) => <Shifted key={monday + it.key} it={it} />)}</div>
          </section>
        )}
        <Moments by={by} />
        {GROUPS.map(([g, title]) => {
          const list = items.filter((i) => groupOf(i.key) === g);
          return list.length ? (
            <section key={g} className="s12 sec">
              <Eb g={g}>{title}</Eb>
              <div className="mrows wide">{list.map((it) => <WeekRow key={it.key} it={it} />)}</div>
            </section>
          ) : null;
        })}
      </div>
      <details className="hint-i">
        <summary>Was heißt das?</summary>
        <p>
          Eine Woche läuft von Montag bis Sonntag. Je Kennzahl steht der Schnitt der erfassten Tage, bei Trainings die Summe. Üblich sind
          8 von 10 deiner Wochen aus dem halben Jahr davor (ab 8 Wochen). Verglichen wird ab 4 erfassten Tagen, Gewicht ab einer Wägung,
          Summen erst nach Ende der Woche und ab 6 Tagen. Beschreibung deiner Werte, keine Bewertung.
        </p>
      </details>
    </section>
  );
}
