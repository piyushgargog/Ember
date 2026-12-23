//! What Ember says on its own: a bill the payments show as paid, what is overdue, and the short brief on Today.
use std::sync::Arc;

use ember_core::{
    Record,
    ai::{Env, facts::{Summary, smart_summary}, proactive::{note_paid, paid_bills}},
    now_ms,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use jiff::tz::TimeZone;

use crate::{Ember, Stage, gemma::NoModel, talk, theme::*, ui::*};

/// The brief under the day's line.
#[derive(Default)]
pub enum Brief {
    #[default]
    None,
    /// Gemma is writing it.
    Coming,
    Here(SharedString),
}

fn write_brief(records: &[Arc<Record>], when: Summary, model: &dyn ember_core::ai::Model) -> String {
    let zone = TimeZone::system();
    let records: Vec<&Record> = records.iter().map(|record| &**record).collect();
    smart_summary(&records, when, model, &Env { now: now_ms(), zone: &zone, parse: &talk::parse })
}

impl Ember {
    /// Once after an unlock, when the other devices' changes are here: marks bills as paid that the payments show as
    /// paid, with Undo, and says once a day what is overdue.
    pub(crate) fn look_around(&mut self, cx: &mut Context<Self>) {
        if self.looked || self.stage != Stage::Open {
            return;
        }
        self.looked = true;
        let (records, gemma) = (self.snapshot(), self.gemma.clone());
        let settings = self.with(|vault| vault.settings().cloned()).unwrap_or_default();
        let (tell, answer) = futures::channel::oneshot::channel();
        std::thread::spawn(move || {
            let records: Vec<&Record> = records.iter().map(|record| &**record).collect();
            let zone = TimeZone::system();
            tell.send(match &gemma {
                Some(gemma) => paid_bills(&records, &settings, gemma, now_ms(), &zone),
                None => paid_bills(&records, &settings, &NoModel, now_ms(), &zone),
            }).ok();
        });
        cx.spawn(async move |this, cx| {
            let Ok(sure) = answer.await else { return };
            this.update(cx, |this, cx| {
                if this.stage != Stage::Open {
                    return;
                }
                match this.with(|vault| note_paid(vault, &sure, now_ms(), &TimeZone::system())) {
                    Ok(seen) if !seen.paid.is_empty() => this.saved(format!("Marked as paid: {}", seen.paid.join(", ")), seen.undo),
                    // Never over the line that offers an Undo.
                    Ok(seen) => if let (Some(nudge), None) = (seen.nudge, &this.notice) {
                        this.say(nudge, cx);
                    },
                    Err(error) => eprintln!("looking around: {error}"),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn write_brief(&mut self, when: Summary, cx: &mut Context<Self>) {
        if matches!(self.brief, Brief::Coming) {
            return;
        }
        self.brief = Brief::Coming;
        let (records, gemma) = (self.snapshot(), self.gemma.clone());
        let (tell, answer) = futures::channel::oneshot::channel();
        std::thread::spawn(move || tell.send(match &gemma {
            Some(gemma) => write_brief(&records, when, gemma),
            None => write_brief(&records, when, &NoModel),
        }).ok());
        cx.spawn(async move |this, cx| {
            let text = answer.await;
            this.update(cx, |this, cx| {
                // Locked meanwhile: the words are forgotten.
                if matches!(this.brief, Brief::Coming) {
                    this.brief = text.map_or(Brief::None, |text| Brief::Here(text.into()));
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    pub(crate) fn brief_line(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let coming = matches!(self.brief, Brief::Coming);
        let button = |id: &'static str, symbol: &'static str, word: &'static str, when: Summary| {
            quiet(id, Some(symbol), word).when(coming, |button| button.opacity(0.5)).on_click(cx.listener(move |this, _, _, cx| this.write_brief(when, cx)))
        };
        div().mt_4().pt_5().border_t_1().border_color(rgb(LINE)).flex().flex_col().gap_3()
            .child(
                div().flex().flex_wrap().gap_2()
                    .child(button("brief-day", "sun", "Plan my day", Summary::Morning))
                    .child(button("brief-night", "check", "Review today", Summary::Night))
                    .child(button("brief-week", "calendar", "Review my week", Summary::Week)),
            )
            .when(coming, |brief| brief.child(div().text_color(rgb(ASH)).child("Writing your brief…")))
            .when_some(if let Brief::Here(text) = &self.brief { Some(text.clone()) } else { None }, |brief, text| {
                brief.child(div().text_color(rgb(SOFT)).line_height(px(24.)).child(text))
            })
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn a_brief_comes_without_gemma_and_names_the_day() {
        let mut vault = crate::demo::vault().unwrap();
        crate::demo::open(&mut vault).unwrap();
        let records: Vec<Arc<Record>> = vault.records().unwrap().values().cloned().collect();
        let brief = write_brief(&records, Summary::Morning, &NoModel);
        assert!(brief.contains("Good morning") && brief.contains("Pay the electricity bill"), "{brief}");
        assert!(!write_brief(&records, Summary::Week, &NoModel).is_empty());
        // Nothing from the vault gets into it.
        assert!(!brief.contains("sunshine1") && !brief.contains("vT9#"));
    }
}
