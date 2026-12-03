//! Wochenrückblick (Verlauf › Woche): eine Kalenderwoche (Mo–So) gegen die eigenen Wochen davor. Nur beschreibend.
//!
//! - Wochenwert: Mittel der erfassten Tage, Training als Summe. Verglichen wird ab 4 von 7 Tagen (Gewicht ab einer
//!   Wägung); Summen erst, wenn die Woche vorbei ist und 6 Tage erfasst sind.
//! - Üblich = mittlere 80 % der Wochenwerte der 26 Wochen davor, ab 8 Wochen. Wochenmittel streuen viel weniger als
//!   Einzeltage, deshalb Wochen gegen Wochen und nicht gegen den Tagesbereich von „Heute“.

use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde::Serialize;
use tauri::AppHandle;

use crate::daily::{day_num, day_str};
use crate::health;
use crate::normal::{status, Usual};
use crate::stats::{median, quantile};

const WEEKS: i64 = 26;
const MIN_WEEKS: usize = 8;
const TREND: i64 = 12;
const MIN_DAYS: usize = 4;
/// Summen brauchen fast die ganze Woche, sonst wirkt ein fehlender Tag wie weniger Training
const SUM_DAYS: usize = 6;

#[derive(Clone, Copy, PartialEq)]
enum Agg {
    /// Mittel; Zahl = Tage, ab denen die Woche verglichen wird
    Mean(usize),
    /// Summe; ein Tag ohne Training zählt 0, erfasst ist ein Tag mit Schritten
    Sum,
}
use Agg::*;

const KEYS: &[(&str, Agg)] = &[
    ("sleep_min", Mean(MIN_DAYS)), ("onset", Mean(MIN_DAYS)), ("wake", Mean(MIN_DAYS)), ("efficiency", Mean(MIN_DAYS)),
    ("deep_min", Mean(MIN_DAYS)), ("rem_min", Mean(MIN_DAYS)), ("hr_night", Mean(MIN_DAYS)),
    ("rhr", Mean(MIN_DAYS)), ("hrv", Mean(MIN_DAYS)), ("resp", Mean(MIN_DAYS)), ("spo2", Mean(MIN_DAYS)),
    ("steps", Mean(MIN_DAYS)), ("active_kcal", Mean(MIN_DAYS)), ("workout_n", Sum), ("workout_min", Sum), ("trimp", Sum),
    ("energy", Mean(MIN_DAYS)), ("protein", Mean(MIN_DAYS)), ("weight", Mean(1)),
];

#[derive(Serialize, Debug)]
pub struct Item {
    pub key: &'static str,
    pub sum: bool,
    pub value: f64,
    /// Erfasste Tage der Woche
    pub n: usize,
    /// Genug Tage (bei Summen: Woche vorbei), um zu vergleichen
    pub full: bool,
    /// Wert der Vorwoche, nur wenn sie vergleichbar ist
    pub prev: Option<f64>,
    pub usual: Option<Usual>,
    pub status: Option<&'static str>,
    /// Montag bis Sonntag
    pub days: Vec<Option<f64>>,
    /// Die letzten 12 Wochenwerte, der letzte ist diese Woche
    pub weeks: Vec<Option<f64>>,
}

#[derive(Serialize, Debug)]
pub struct Week {
    /// Montag der gezeigten Woche; `None` = noch keine Werte
    pub monday: Option<String>,
    pub running: bool,
    pub prev: Option<String>,
    pub next: Option<String>,
    pub items: Vec<Item>,
}

/// Montag der Woche, in der der Tag liegt (Tag 0 = 1.1.1970, ein Donnerstag)
fn monday_of(d: i64) -> i64 {
    d - (d + 3).rem_euclid(7)
}

type Data = HashMap<String, HashMap<i64, f64>>;

/// (Wert, erfasste Tage, vergleichbar) der Woche ab Montag `m`; `this` = Montag der laufenden Woche
fn week_value(data: &Data, key: &str, agg: Agg, m: i64, this: i64) -> (Option<f64>, usize, bool) {
    let of = |k: &str| (m..m + 7).filter_map(|d| data.get(k)?.get(&d).copied()).collect::<Vec<_>>();
    let v = of(key);
    match agg {
        Mean(min) => ((!v.is_empty()).then(|| v.iter().sum::<f64>() / v.len() as f64), v.len(), v.len() >= min),
        Sum => {
            let n = of("steps").len();
            ((n > 0).then(|| v.iter().sum()), n, n >= SUM_DAYS && m < this)
        }
    }
}

/// Ohne Wahl: die jüngste abgeschlossene Woche mit mindestens 4 erfassten Tagen (angebrochene Wochen nach einer
/// Sync-Pause sagen nichts), sonst die jüngste mit Werten, sonst die laufende.
fn default_week(c: &Connection, this: i64) -> rusqlite::Result<i64> {
    let mut st = c.prepare("SELECT DISTINCT day FROM daily WHERE day < ?1 ORDER BY day DESC LIMIT 400")?;
    let mondays: Vec<i64> = st
        .query_map([day_str(this)], |r| r.get::<_, String>(0))?
        .filter_map(|d| d.ok().and_then(|d| day_num(&d)).map(monday_of))
        .collect();
    let enough = mondays.iter().find(|m| mondays.iter().filter(|x| x == m).count() >= MIN_DAYS);
    Ok(*enough.or(mondays.first()).unwrap_or(&this))
}

pub fn week_of(c: &Connection, today: &str, monday: Option<&str>) -> rusqlite::Result<Week> {
    let empty = Week { monday: None, running: false, prev: None, next: None, items: vec![] };
    let Some(now) = day_num(today) else { return Ok(empty) };
    let this = monday_of(now);
    let first: Option<String> = c.query_row("SELECT MIN(day) FROM daily WHERE day <= ?1", [today], |r| r.get(0))?;
    let Some(first) = first.as_deref().and_then(day_num).map(monday_of) else { return Ok(empty) };
    let m = match monday.and_then(day_num) {
        Some(d) => monday_of(d).clamp(first, this),
        None => default_week(c, this)?,
    };
    let mut data: Data = HashMap::new();
    let keys = KEYS.iter().map(|k| format!("'{}'", k.0)).collect::<Vec<_>>().join(",");
    let mut st = c.prepare(&format!("SELECT day, key, value FROM daily WHERE day >= ?1 AND day <= ?2 AND quality >= 1 AND key IN ({keys})"))?;
    let rows = st.query_map(params![day_str(m - 7 * WEEKS), day_str((m + 6).min(now))], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, f64>(2)?))
    })?;
    for row in rows {
        let (day, key, v) = row?;
        if let Some(d) = day_num(&day) {
            data.entry(key).or_default().insert(d, v);
        }
    }
    let mut items = Vec::new();
    for &(key, agg) in KEYS {
        let (value, n, full) = week_value(&data, key, agg, m, this);
        let Some(value) = value else { continue };
        let past = |k: i64| {
            let (v, _, full) = week_value(&data, key, agg, m - 7 * k, this);
            v.filter(|_| full)
        };
        let mut before: Vec<f64> = (1..=WEEKS).filter_map(past).collect();
        let usual = (before.len() >= MIN_WEEKS).then(|| {
            let med = median(&mut before);
            Usual { median: med, lo: quantile(&before, 0.1), hi: quantile(&before, 0.9), n: before.len() }
        });
        // Trainings, die es nie gab, sind kein Befund
        if agg == Sum && value == 0.0 && before.iter().all(|x| *x == 0.0) {
            continue;
        }
        items.push(Item {
            key,
            sum: agg == Sum,
            value,
            n,
            full,
            prev: past(1),
            status: usual.as_ref().filter(|_| full).map(|u| status(value, u)),
            usual,
            days: (m..m + 7).map(|d| data.get(key).and_then(|x| x.get(&d)).copied()).collect(),
            weeks: (1..TREND).rev().map(past).chain([Some(value)]).collect(),
        });
    }
    Ok(Week {
        monday: Some(day_str(m)),
        running: m == this,
        prev: (m > first).then(|| day_str(m - 7)),
        next: (m < this).then(|| day_str(m + 7)),
        items,
    })
}

/// `today`: heutiges Datum in Ortszeit; `monday`: gewählte Woche (ohne: die letzte abgeschlossene).
#[tauri::command]
pub async fn week_view(app: AppHandle, today: String, monday: Option<String>) -> Result<Week, String> {
    week_of(&health::conn(&app)?, &today, monday.as_deref()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(c: &Connection, day: i64, key: &str, v: f64) {
        c.execute("INSERT OR REPLACE INTO daily VALUES (?1, ?2, ?3, 'Zepp', 2)", params![day_str(day), key, v]).unwrap();
    }

    #[test]
    fn woche_gegen_wochen() {
        let c = Connection::open_in_memory().unwrap();
        health::migrate(&c).unwrap();
        assert_eq!(week_of(&c, "2026-12-03", None).unwrap().monday, None);
        let this = day_num("2026-11-30").unwrap(); // Montag
        assert_eq!(monday_of(this + 3), this);
        assert_eq!(monday_of(this - 1), this - 7);
        // 12 gleichmäßige Wochen, dann eine mit kurzen Nächten und doppelt so viel Training
        for w in 1..=13 {
            for i in 0..7 {
                let d = this - 7 * w + i;
                put(&c, d, "sleep_min", if w == 1 { 360.0 } else { 440.0 + (w % 3) as f64 * 10.0 });
                put(&c, d, "steps", 8000.0);
                if i < 2 {
                    put(&c, d, "workout_min", if w == 1 { 120.0 } else { 55.0 + (w % 3) as f64 * 5.0 });
                }
            }
        }
        for i in 0..3 {
            put(&c, this + i, "sleep_min", 450.0);
            put(&c, this + i, "steps", 9000.0);
            put(&c, this + i, "workout_min", 30.0);
        }
        let w = week_of(&c, "2026-12-03", None).unwrap();
        assert_eq!(w.monday.as_deref(), Some("2026-11-23"));
        assert!(!w.running);
        assert_eq!((w.prev.as_deref(), w.next.as_deref()), (Some("2026-11-16"), Some("2026-11-30")));
        let get = |w: &Week, k: &str| w.items.iter().position(|i| i.key == k).unwrap();
        let s = &w.items[get(&w, "sleep_min")];
        assert_eq!((s.value, s.n, s.status, s.prev), (360.0, 7, Some("niedriger"), Some(460.0)));
        assert_eq!(s.usual.as_ref().unwrap().n, 12);
        assert_eq!((s.days.len(), s.weeks.len(), s.weeks[11]), (7, 12, Some(360.0)));
        let t = &w.items[get(&w, "workout_min")];
        assert_eq!((t.sum, t.value, t.n, t.status), (true, 240.0, 7, Some("höher")));
        assert_eq!(w.items[get(&w, "steps")].status, Some("üblich"));
        // laufende Woche: 3 Tage, nichts wird bewertet; Auswahl in der Zukunft wird auf sie begrenzt
        let r = week_of(&c, "2026-12-03", Some("2027-01-15")).unwrap();
        assert!(r.running && r.next.is_none());
        let t = &r.items[get(&r, "workout_min")];
        assert_eq!((t.value, t.full, t.status), (90.0, false, None));
        assert_eq!(r.items[get(&r, "sleep_min")].status, None);
        // eine Woche mit nur 3 Tagen wird nicht vorausgewählt
        assert_eq!(week_of(&c, "2026-12-10", None).unwrap().monday.as_deref(), Some("2026-11-23"));
        // erste Woche: kein Zurück, kein üblicher Bereich
        let f = week_of(&c, "2026-12-03", Some("2000-01-01")).unwrap();
        assert!(f.prev.is_none() && f.items.iter().all(|i| i.usual.is_none()));
        // vorbei, aber nur 5 Tage erfasst: Mittel werden verglichen, Summen nicht
        for i in 3..5 {
            put(&c, this + i, "sleep_min", 450.0);
            put(&c, this + i, "steps", 9000.0);
        }
        let p = week_of(&c, "2026-12-10", Some("2026-11-30")).unwrap();
        let t = &p.items[get(&p, "workout_min")];
        assert_eq!((t.n, t.full, t.status), (5, false, None));
        assert!(p.items[get(&p, "sleep_min")].status.is_some());
    }
}
