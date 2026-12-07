//! Voxear's scenes, prefabs and data assets, all TOML. An Obj lists its scripts by full C# type
//! name (`behaviours = ["Game.Spinner"]`, and `components` for IComponent structs), with their
//! fields' values under `fields."Game.Spinner"`. A prefab instance (`prefab = "Prefabs/Lamp.prefab"`,
//! or the prefab's GUID) sets its root's fields the same way, and changes Objs inside it under
//! `overrides."2"`. A data asset (`.asset`) names its Definition with `type = "Game.WeaponStats"`
//! and holds its fields in `[fields]`.

use std::collections::{BTreeMap, HashMap};

use serde::Deserialize;
use toml::{Spanned, Value};

use super::{Field, Use, prefab_mark};

const MAX_VALUE_CHARS: usize = 80;
const MAX_DEPTH: usize = 64;

#[derive(Default)]
pub struct VoxearFile {
    pub uses: Vec<Use>,
    /// Every Obj by id, to name the Objs inside instances of this prefab.
    pub objs: HashMap<i64, Obj>,
}

pub struct Obj {
    pub name: String,
    pub parent: Option<i64>,
    pub prefab: Option<String>,
}

type FieldTable = BTreeMap<String, Spanned<Value>>;

#[derive(Deserialize)]
struct FileData {
    #[serde(default, rename = "obj")]
    objs: Vec<Spanned<ObjData>>,
    #[serde(default, rename = "type")]
    definition: Option<Spanned<String>>,
    #[serde(default)]
    fields: Option<FieldTable>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ObjData {
    id: i64,
    name: String,
    parent: Option<i64>,
    prefab: Option<String>,
    behaviours: Vec<Spanned<String>>,
    components: Vec<Spanned<String>>,
    fields: BTreeMap<String, Spanned<FieldTable>>,
    overrides: BTreeMap<String, Scripts>,
}

/// What an Obj, or an override of one inside a prefab instance, says about scripts.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Scripts {
    behaviours: Vec<Spanned<String>>,
    components: Vec<Spanned<String>>,
    fields: BTreeMap<String, Spanned<FieldTable>>,
}

/// The 1-based line of each byte offset.
struct Lines(Vec<usize>);

impl Lines {
    fn new(text: &str) -> Self {
        Self(text.match_indices('\n').map(|(i, _)| i).collect())
    }

    fn of(&self, offset: usize) -> usize {
        self.0.partition_point(|&end| end < offset) + 1
    }
}

/// Reads a scene, prefab, dimension or data asset; `name` names a data asset's object.
pub fn parse(text: &str, name: &str) -> Result<VoxearFile, toml::de::Error> {
    let FileData {
        objs,
        definition,
        fields,
    } = toml::from_str(text)?;
    let lines = Lines::new(text);
    let mut file = VoxearFile::default();
    for obj in &objs {
        let obj = obj.get_ref();
        let obj_info = Obj {
            name: obj.name.clone(),
            parent: obj.parent,
            prefab: obj.prefab.clone(),
        };
        file.objs.insert(obj.id, obj_info);
    }
    for obj in objs {
        let obj = obj.into_inner();
        let path = obj_path(&file.objs, obj.id);
        let own = Scripts {
            behaviours: obj.behaviours,
            components: obj.components,
            fields: obj.fields,
        };
        add_uses(&mut file, &own, &path, &lines);
        for (inner, scripts) in &obj.overrides {
            let inner_path = match &obj.prefab {
                Some(prefab) => format!("{path}/{}", prefab_mark(prefab, inner)),
                None => format!("{path}/#{inner}"),
            };
            add_uses(&mut file, scripts, &inner_path, &lines);
        }
    }
    if let Some(definition) = &definition {
        let fields = fields
            .as_ref()
            .map(|t| fields_of(t, &file.objs, &lines))
            .unwrap_or_default();
        file.uses.push(Use {
            script: definition.get_ref().clone(),
            line: lines.of(definition.span().start),
            object: name.to_string(),
            fields,
            instance: false,
        });
    }
    Ok(file)
}

fn add_uses(file: &mut VoxearFile, scripts: &Scripts, object: &str, lines: &Lines) {
    let own: Vec<&Spanned<String>> = scripts.behaviours.iter().chain(&scripts.components).collect();
    for script in &own {
        let fields = scripts
            .fields
            .get(script.get_ref())
            .map(|t| fields_of(t.get_ref(), &file.objs, lines));
        file.uses.push(Use {
            script: script.get_ref().clone(),
            line: lines.of(script.span().start),
            object: object.to_string(),
            fields: fields.unwrap_or_default(),
            instance: false,
        });
    }
    // Fields for a script the Obj doesn't list: a prefab instance setting its root's.
    for (script, table) in &scripts.fields {
        if own.iter().any(|s| s.get_ref() == script) {
            continue;
        }
        file.uses.push(Use {
            script: script.clone(),
            line: lines.of(table.span().start),
            object: object.to_string(),
            fields: fields_of(table.get_ref(), &file.objs, lines),
            instance: true,
        });
    }
}

fn fields_of(table: &FieldTable, objs: &HashMap<i64, Obj>, lines: &Lines) -> Vec<Field> {
    table
        .iter()
        .map(|(name, value)| Field {
            name: name.clone(),
            value: show(value.get_ref(), objs),
            line: lines.of(value.span().start),
        })
        .collect()
}

/// Where an Obj sits, by name: `Fireflies/Lamp`. An instance left unnamed takes its prefab root's name.
fn obj_path(objs: &HashMap<i64, Obj>, id: i64) -> String {
    let mut names = Vec::new();
    let mut at = Some(id);
    for _ in 0..MAX_DEPTH {
        let Some(obj) = at.and_then(|id| objs.get(&id)) else {
            break;
        };
        names.push(obj_name(obj));
        at = obj.parent;
    }
    names.reverse();
    names.join("/")
}

pub fn obj_name(obj: &Obj) -> String {
    match &obj.prefab {
        Some(prefab) if obj.name.is_empty() => prefab_mark(prefab, ""),
        _ => obj.name.clone(),
    }
}

/// The Obj a value like `{ obj = 2 }` points at, by name.
fn obj_ref(value: &Value, objs: &HashMap<i64, Obj>) -> Option<String> {
    let table = value.as_table().filter(|t| t.len() == 1)?;
    match table.get("obj")? {
        Value::Integer(id) => Some(objs.get(id).map(obj_name).unwrap_or_else(|| format!("Obj {id}"))),
        Value::String(path) => Some(format!("Obj {path}")),
        _ => None,
    }
}

fn clip(text: String) -> String {
    if text.chars().count() <= MAX_VALUE_CHARS {
        return text;
    }
    let mut cut: String = text.chars().take(MAX_VALUE_CHARS - 1).collect();
    cut.push('…');
    cut
}

/// A value as the scene writes it, with Objs named.
fn show(value: &Value, objs: &HashMap<i64, Obj>) -> String {
    if let Some(name) = obj_ref(value, objs) {
        return name;
    }
    if let Value::Array(items) = value {
        let refs: Option<Vec<String>> = items.iter().map(|v| obj_ref(v, objs)).collect();
        if let Some(refs) = refs.filter(|r| !r.is_empty()) {
            return clip(format!("[{}]", refs.join(", ")));
        }
        let text = value.to_string();
        if text.chars().count() > MAX_VALUE_CHARS {
            return format!("[{} item{}]", items.len(), if items.len() == 1 { "" } else { "s" });
        }
        return text;
    }
    clip(value.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NIGHT: &str = r#"# Voxear scene
format = 1

[[obj]]
id = 2
name = "Monolith"
behaviours = ["Hello.Turner"]
fields."Hello.Turner" = { target = [0.0, 2.2, -7.0], degrees_per_second = 40.0 }

[[obj]]
id = 3
name = "Violet lamp"
prefab = "Prefabs/Lamp.prefab"
parent = 11

[[obj]]
id = 9
prefab = "Prefabs/AmberLamp.prefab"
fields."Hello.Pulse" = { speed = 2.0 }
[obj.overrides.2.fields."Hello.Glow"]
strength = 0.5

[[obj]]
id = 11
name = "Fireflies"
behaviours = ["Hello.FireflySpawner"]
components = ["Hello.Spin"]
[obj.fields."Hello.FireflySpawner"]
firefly = "Prefabs/Firefly.prefab"
lamps = [{ obj = 3 }, { obj = 9 }]
rare_chance = 0.1
[[obj.fields."Hello.FireflySpawner".waves]]
count = 3
"#;

    fn summary(file: &VoxearFile) -> Vec<(String, String, usize, bool)> {
        file.uses
            .iter()
            .map(|u| (u.script.clone(), u.object.clone(), u.line, u.instance))
            .collect()
    }

    #[test]
    fn finds_behaviours_components_and_instance_fields() {
        let file = parse(NIGHT, "Night").unwrap();
        assert_eq!(
            summary(&file),
            vec![
                ("Hello.Turner".into(), "Monolith".into(), 7, false),
                (
                    "Hello.Pulse".into(),
                    "\u{1}Prefabs/AmberLamp.prefab|\u{1}".into(),
                    19,
                    true
                ),
                (
                    "Hello.Glow".into(),
                    "\u{1}Prefabs/AmberLamp.prefab|\u{1}/\u{1}Prefabs/AmberLamp.prefab|2\u{1}".into(),
                    20,
                    true
                ),
                ("Hello.FireflySpawner".into(), "Fireflies".into(), 26, false),
                ("Hello.Spin".into(), "Fireflies".into(), 27, false),
            ]
        );
    }

    #[test]
    fn shows_field_values_with_objs_named() {
        let file = parse(NIGHT, "Night").unwrap();
        let fields = |i: usize| -> Vec<(String, String, usize)> {
            file.uses[i]
                .fields
                .iter()
                .map(|f| (f.name.clone(), f.value.clone(), f.line))
                .collect()
        };
        assert_eq!(
            fields(0),
            vec![
                ("degrees_per_second".into(), "40.0".into(), 8),
                ("target".into(), "[0.0, 2.2, -7.0]".into(), 8),
            ]
        );
        assert_eq!(
            fields(3),
            vec![
                ("firefly".into(), "\"Prefabs/Firefly.prefab\"".into(), 29),
                (
                    "lamps".into(),
                    "[Violet lamp, \u{1}Prefabs/AmberLamp.prefab|\u{1}]".into(),
                    30
                ),
                ("rare_chance".into(), "0.1".into(), 31),
                ("waves".into(), "[{ count = 3 }]".into(), 32),
            ]
        );
        assert!(fields(4).is_empty());
    }

    #[test]
    fn names_objs_by_their_parents() {
        let file = parse(NIGHT, "Night").unwrap();
        assert_eq!(obj_path(&file.objs, 3), "Fireflies/Violet lamp");
    }

    #[test]
    fn reads_data_assets() {
        let text = "type = \"Voxear.Item\"\n\n[fields]\nplaces = \"Blocks/Oak Log.block\"\n";
        let file = parse(text, "Oak Log").unwrap();
        assert_eq!(summary(&file), vec![("Voxear.Item".into(), "Oak Log".into(), 1, false)]);
        assert_eq!(file.uses[0].fields[0].value, "\"Blocks/Oak Log.block\"");
        assert_eq!(file.uses[0].fields[0].line, 4);
    }
}
