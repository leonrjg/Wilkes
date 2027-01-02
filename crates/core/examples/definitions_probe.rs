//! Fetches the definitions Wilkes can keep, and looks terms up in them.
//!
//!     definitions_probe <directory> fetch
//!     definitions_probe <directory> <term>...
//!     definitions_probe page <document> <page>
//!
//! The last prints what a term on a page would be understood by.

use std::time::Instant;

use tokio_util::sync::CancellationToken;
use wilkes_core::definitions::{self, DefinitionReporter};
use wilkes_core::types::SourceOrigin;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let directory = std::path::PathBuf::from(args.next().expect("a directory"));
    let terms: Vec<String> = args.collect();
    if let ("page", [document, page]) = (directory.to_str().unwrap_or_default(), &terms[..]) {
        let started = Instant::now();
        let origin = SourceOrigin::PdfPage {
            page: page.parse()?,
            bbox: None,
        };
        let text = definitions::text_around(document.as_ref(), &origin, None)?;
        println!(
            "{text}\n-- {} characters in {:?}",
            text.chars().count(),
            started.elapsed()
        );
        return Ok(());
    }
    if terms == ["fetch"] {
        for source in definitions::sources() {
            let (tx, mut reports) = tokio::sync::mpsc::channel(64);
            let started = Instant::now();
            tokio::spawn(async move {
                while let Some(report) = reports.recv().await {
                    eprintln!("{:>5} s {report:?}", started.elapsed().as_secs());
                }
            });
            let reporter = DefinitionReporter::new(source.id(), Some(tx));
            let cancel = CancellationToken::new();
            let written =
                definitions::fetch(&directory, source.as_ref(), &reporter, &cancel).await?;
            println!("{written:?} in {} s", started.elapsed().as_secs());
        }
        println!("{:#?}", definitions::status(&directory)?);
        return Ok(());
    }
    for term in terms {
        let started = Instant::now();
        let senses = definitions::senses(&directory, &term)?;
        println!("== {term}: {} in {:?}", senses.len(), started.elapsed());
        for sense in senses {
            let text: String = sense.text.chars().take(110).collect();
            println!(
                "   {} -> {} {} | {} | {}",
                sense.name,
                sense.title,
                sense.section.map(|s| format!("#{s}")).unwrap_or_default(),
                sense.description.unwrap_or_default(),
                text.replace('\n', " / ")
            );
        }
    }
    Ok(())
}
