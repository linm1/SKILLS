//! The `models` command: what the user may write in roles.yaml.

use crate::casting::Casting;
use crate::{catalog, model_id, role, Paths};
use std::collections::BTreeSet;

pub fn command(paths: &Paths) -> i32 {
    let casting = match Casting::load(&paths.root) {
        Ok(casting) => casting,
        Err(message) => {
            eprintln!("ERROR: {message}");
            return 1;
        }
    };
    let catalog = catalog::from_t3(&paths.t3);
    for id in &catalog.broken {
        eprintln!("WARNING: T3's list for \"{id}\" could not be read");
    }
    let running: Vec<_> = catalog
        .providers
        .iter()
        .filter(|(_, p)| p.blocked.is_none())
        .collect();
    if running.is_empty() {
        eprintln!(
            "ERROR: T3 lists no provider that can run. In roles.yaml, write exact model names."
        );
        return 1;
    }
    for (id, provider) in running {
        let mut names = vec![id.as_str()];
        names.extend(role::other_names(id, &catalog, &casting));
        println!("{id}\n  provider names: {}", names.join(", "));
        let families: BTreeSet<String> = provider
            .models
            .iter()
            .map(|m| model_id::parse(&m.id).family)
            .collect();
        println!(
            "  families: {}",
            families.into_iter().collect::<Vec<_>>().join(", ")
        );
        println!("  models and effort values:");
        for model in &provider.models {
            let effort = match role::effort_choice(model, id, &casting) {
                Some((_, values)) => format!("{}, default", values.join(", ")),
                None => "default".into(),
            };
            println!("    {}: {effort}", model.id);
        }
    }
    0
}
