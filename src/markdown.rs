use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd, html};
use serde::Serialize;

#[derive(Serialize)]
pub struct Rendered {
    html: String,
    headings: Vec<Heading>,
}

impl Rendered {
    pub fn empty() -> Self {
        Self {
            html: String::new(),
            headings: Vec::new(),
        }
    }
}

#[derive(Serialize)]
struct Heading {
    id: String,
    title: String,
    level: u8,
    line: usize,
}

pub fn render(source: &str, document_revision: u64) -> Rendered {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_GFM;
    let parser = Parser::new_ext(source, options).into_offset_iter();
    let mut headings = Vec::new();
    let mut events = Vec::new();
    let mut used_ids = HashSet::new();
    let mut current_heading: Option<(usize, Heading)> = None;
    let mut last_heading_offset = 0;
    let mut line = 1;

    for (event, range) in parser {
        let event = match event {
            Event::Start(Tag::Heading { level, .. }) => {
                line += source.as_bytes()[last_heading_offset..range.start]
                    .iter()
                    .filter(|byte| **byte == b'\n')
                    .count();
                last_heading_offset = range.start;
                current_heading = Some((
                    events.len(),
                    Heading {
                        id: String::new(),
                        title: String::new(),
                        level: level as u8,
                        line,
                    },
                ));
                heading_start(level, String::new())
            }
            Event::End(TagEnd::Heading(level)) => {
                if let Some((start, mut heading)) = current_heading.take() {
                    heading.title = heading.title.trim().to_owned();
                    let base = slug(&heading.title);
                    let mut id = base.clone();
                    let mut suffix = 1;
                    while !used_ids.insert(id.clone()) {
                        id = format!("{base}-{suffix}");
                        suffix += 1;
                    }
                    heading.id = format!("md-{id}");
                    events[start] = heading_start(level, heading.id.clone());
                    headings.push(heading);
                }
                Event::End(TagEnd::Heading(level))
            }
            Event::Text(ref text) | Event::Code(ref text) => {
                if let Some((_, heading)) = &mut current_heading {
                    heading.title.push_str(text);
                }
                event
            }
            Event::SoftBreak | Event::HardBreak => {
                if let Some((_, heading)) = &mut current_heading {
                    heading.title.push(' ');
                }
                event
            }
            Event::Html(text) | Event::InlineHtml(text) => Event::Text(text),
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                title,
                id,
            }) => {
                let destination = if dest_url.starts_with('#') {
                    dest_url
                } else {
                    format!("#open/{}", utf8_percent_encode(&dest_url, NON_ALPHANUMERIC)).into()
                };
                Event::Start(Tag::Link {
                    link_type,
                    dest_url: destination,
                    title,
                    id,
                })
            }
            Event::Start(Tag::Image {
                link_type,
                dest_url,
                title,
                id,
            }) => {
                let destination = if is_web_url(&dest_url) {
                    dest_url
                } else {
                    format!(
                        "/image/{document_revision}/{}",
                        utf8_percent_encode(&dest_url, NON_ALPHANUMERIC)
                    )
                    .into()
                };
                Event::Start(Tag::Image {
                    link_type,
                    dest_url: destination,
                    title,
                    id,
                })
            }
            other => other,
        };
        events.push(event);
    }
    let mut html = String::with_capacity(source.len());
    html::push_html(&mut html, events.into_iter());
    Rendered { html, headings }
}

fn heading_start(level: HeadingLevel, id: String) -> Event<'static> {
    Event::Start(Tag::Heading {
        level,
        id: Some(id.into()),
        classes: Vec::new(),
        attrs: Vec::new(),
    })
}

fn slug(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .flat_map(char::to_lowercase)
        .filter_map(|character| {
            if character.is_alphanumeric() || matches!(character, '_' | '-') {
                Some(character)
            } else if character.is_whitespace() {
                Some('-')
            } else {
                None
            }
        })
        .collect();
    if cleaned.is_empty() {
        "heading".to_owned()
    } else {
        cleaned
    }
}

pub fn is_web_url(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && !target.chars().any(char::is_control)
}

pub fn relative_path(target: &str) -> Option<PathBuf> {
    let target = target.split(['#', '?']).next()?;
    let decoded = percent_decode_str(target).decode_utf8().ok()?;
    if decoded.is_empty() || decoded.contains(':') || decoded.chars().any(char::is_control) {
        return None;
    }
    let path = Path::new(decoded.as_ref());
    if path
        .components()
        .any(|part| matches!(part, Component::Prefix(_) | Component::RootDir))
    {
        return None;
    }
    Some(path.to_owned())
}
