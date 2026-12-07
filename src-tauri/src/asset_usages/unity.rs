//! Unity's text-serialized assets (scenes, prefabs, ScriptableObject assets): YAML documents, one
//! per object, each headed `--- !u!<class> &<fileID>`. Read a line at a time, and only as far as
//! asset usages need: the script each MonoBehaviour runs (its `m_Script` guid) and its fields, the
//! GameObject hierarchy to name where it sits, prefab instances' modifications, and the methods
//! UnityEvents call.

use std::collections::HashMap;
use std::io::BufRead;

use super::{Field, Use, prefab_mark};

const GAME_OBJECT: u32 = 1;
const TRANSFORM: u32 = 4;
const MONO_BEHAVIOUR: u32 = 114;
const RECT_TRANSFORM: u32 = 224;
const PREFAB_INSTANCE: u32 = 1001;

/// Every MonoBehaviour writes these before its own fields.
const HEADER_KEYS: &[&str] = &[
    "m_ObjectHideFlags",
    "m_CorrespondingSourceObject",
    "m_PrefabInstance",
    "m_PrefabAsset",
    "m_GameObject",
    "m_Enabled",
    "m_EditorHideFlags",
    "m_Script",
    "m_Name",
    "m_EditorClassIdentifier",
];

/// Built-in properties that prefab instances change all the time, and never a script's field.
const BUILT_IN_PROPERTIES: &[&str] = &[
    "m_LocalPosition",
    "m_LocalRotation",
    "m_LocalScale",
    "m_LocalEulerAnglesHint",
    "m_RootOrder",
    "m_Name",
    "m_Layer",
    "m_StaticEditorFlags",
    "m_IsActive",
    "m_TagString",
    "m_Enabled",
    "m_Mesh",
    "m_Materials",
    "m_SelectedEditorRenderState",
    "m_ScaleInLightmap",
    "m_StitchLightmapSeams",
    "m_CastShadows",
    "m_ReceiveShadows",
    "m_AnchoredPosition",
    "m_SizeDelta",
    "m_AnchorMin",
    "m_AnchorMax",
    "m_Pivot",
    "m_ConstrainProportionsScale",
    "m_Sprite",
    "m_Color",
    "m_Text",
    "m_Range",
    "m_Intensity",
    "m_LODs",
];

/// Values are for reading at a glance, not in full.
const MAX_VALUE_CHARS: usize = 80;
const MAX_DEPTH: usize = 64;

#[derive(Default)]
pub struct UnityFile {
    /// MonoBehaviours, `script` being the guid of the script's `.meta`.
    pub uses: Vec<Use>,
    /// Fields that prefab instances here change on a prefab's MonoBehaviours.
    pub mods: Vec<Modification>,
    pub events: Vec<EventCall>,
    /// This file's own MonoBehaviours by fileID, for instances of it elsewhere to find their script.
    pub components: HashMap<i64, Component>,
}

pub struct Component {
    pub script: String,
    pub object: String,
}

pub struct Modification {
    /// The prefab whose object it changes, by guid, and the object's fileID in it.
    pub prefab: String,
    pub target: i64,
    pub line: usize,
    /// Where the instance is in this file.
    pub object: String,
    pub fields: Vec<Field>,
}

/// A UnityEvent's persistent call: `m_MethodName: Foo` on a MonoBehaviour.
pub struct EventCall {
    pub method: String,
    /// The target's type, from `m_TargetAssemblyTypeName` without its assembly; older Unity leaves it out.
    pub type_name: Option<String>,
    /// The target MonoBehaviour's script guid, when it's in the same file.
    pub script: Option<String>,
    pub line: usize,
    /// The object holding the event.
    pub object: String,
}

struct Transform {
    game_object: i64,
    father: i64,
    stripped: bool,
    prefab_instance: i64,
}

#[derive(Default)]
struct Instance {
    parent: i64,
    name: Option<String>,
    prefab: String,
}

struct Mono {
    id: i64,
    game_object: i64,
    script: String,
    name: String,
    line: usize,
    fields: Vec<Field>,
}

struct RawEvent {
    holder: i64,
    method: String,
    type_name: Option<String>,
    target: i64,
    line: usize,
}

#[derive(Default)]
struct RawMod {
    target: i64,
    prefab: String,
    path: String,
    value: String,
    reference: String,
    line: usize,
}

/// A field whose value takes the lines below it: a list, a nested object or a UnityEvent.
#[derive(Default)]
struct Block {
    items: usize,
    scalars: Vec<String>,
    nested: bool,
    calls: Vec<String>,
}

/// What has been read of the document in hand.
#[derive(Default)]
struct Doc {
    class: u32,
    id: i64,
    stripped: bool,
    line: usize,
    game_object: i64,
    father: i64,
    prefab_instance: i64,
    name: Option<String>,
    script: Option<String>,
    fields: Vec<Field>,
    block: Option<Block>,
    /// The last field's flow value (`{…}` or `[…]`) goes on below.
    open_flow: bool,
    call_target: i64,
    call_type: Option<String>,
    instance: Instance,
    modification: Option<RawMod>,
    in_modifications: bool,
    mods: Vec<RawMod>,
}

#[derive(Default)]
struct Parser {
    names: HashMap<i64, String>,
    stripped_objects: HashMap<i64, i64>,
    transforms: HashMap<i64, Transform>,
    owners: HashMap<i64, i64>,
    instances: HashMap<i64, Instance>,
    monos: Vec<Mono>,
    scripts: HashMap<i64, String>,
    mods: Vec<(i64, RawMod)>,
    events: Vec<RawEvent>,
    doc: Option<Doc>,
}

/// Reads a scene, prefab or asset; `None` when it isn't text (binary serialization).
pub fn parse(mut reader: impl BufRead) -> std::io::Result<Option<UnityFile>> {
    let mut buf = Vec::with_capacity(256);
    if reader.read_until(b'\n', &mut buf)? == 0 || !buf.starts_with(b"%YAML") {
        return Ok(None);
    }
    let mut parser = Parser::default();
    let mut number = 1;
    loop {
        buf.clear();
        if reader.read_until(b'\n', &mut buf)? == 0 {
            break;
        }
        number += 1;
        let bytes = buf.strip_suffix(b"\n").unwrap_or(&buf);
        let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
        // Meshes and the like run to megabytes on a line: skip them without reading them.
        if !bytes.starts_with(b"--- ") && !parser.wants_lines(number) {
            continue;
        }
        parser.line(&String::from_utf8_lossy(bytes), number);
    }
    Ok(Some(parser.finish()))
}

fn indent_of(text: &str) -> usize {
    text.len() - text.trim_start_matches(' ').len()
}

/// `key: value` or `key:`, as written.
fn key_value(text: &str) -> Option<(&str, &str)> {
    if let Some(key) = text.strip_suffix(':') {
        return (!key.contains(": ")).then_some((key, ""));
    }
    text.split_once(": ")
}

fn parse_id(text: &str) -> i64 {
    text.parse::<i64>()
        .or_else(|_| text.parse::<u64>().map(|n| n as i64))
        .unwrap_or(0)
}

/// The fileID in `{fileID: 123, …}`.
fn file_id(value: &str) -> i64 {
    let Some(rest) = value.split("fileID: ").nth(1) else {
        return 0;
    };
    parse_id(rest.split([',', '}']).next().unwrap_or("").trim())
}

fn guid_in(value: &str) -> Option<String> {
    let rest = value.split("guid: ").nth(1)?;
    let guid: String = rest.chars().take_while(char::is_ascii_hexdigit).collect();
    (guid.len() == 32).then_some(guid)
}

fn unquote(text: &str) -> &str {
    let text = text.trim();
    for quote in ['\'', '"'] {
        if let Some(inner) = text.strip_prefix(quote).and_then(|t| t.strip_suffix(quote)) {
            return inner;
        }
    }
    text
}

fn clip(text: &str) -> String {
    if text.chars().count() <= MAX_VALUE_CHARS {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(MAX_VALUE_CHARS - 1).collect();
    cut.push('…');
    cut
}

fn balanced(text: &str) -> bool {
    let opens = text.matches(['{', '[']).count();
    let closes = text.matches(['}', ']']).count();
    closes >= opens
}

/// `Array.data[2].x` as `[2].x`, the way the Inspector shows it.
fn pretty_path(path: &str) -> String {
    path.replace(".Array.data[", "[")
        .replace("Array.data[", "[")
        .replace("Array.size", "size")
}

/// Short display of a value as written: vectors and colours as tuples, `{fileID: 0}` as None.
pub fn pretty(value: &str) -> String {
    let value = value.trim();
    let Some(inner) = value.strip_prefix('{').and_then(|v| v.strip_suffix('}')) else {
        return clip(value);
    };
    let pairs: Vec<(&str, &str)> = inner.split(", ").filter_map(|p| p.split_once(": ")).collect();
    let keys: String = pairs.iter().map(|(k, _)| *k).collect();
    let values = || pairs.iter().map(|(_, v)| *v).collect::<Vec<_>>().join(", ");
    match keys.as_str() {
        "fileID" if pairs[0].1 == "0" => "None".into(),
        "xy" | "xyz" | "xyzw" => format!("({})", values()),
        "rgba" => format!("RGBA({})", values()),
        _ => clip(value),
    }
}

impl Parser {
    /// Other components are read only as far as their `m_GameObject`, a few lines in.
    fn wants_lines(&self, number: usize) -> bool {
        self.doc.as_ref().is_some_and(|d| {
            matches!(
                d.class,
                GAME_OBJECT | TRANSFORM | RECT_TRANSFORM | MONO_BEHAVIOUR | PREFAB_INSTANCE
            ) || (d.game_object == 0 && number <= d.line + 10)
        })
    }

    fn line(&mut self, text: &str, number: usize) {
        if let Some(header) = text.strip_prefix("--- !u!") {
            self.end_doc();
            let mut parts = header.split_whitespace();
            let class = parts.next().and_then(|c| c.parse().ok()).unwrap_or(0);
            let id = parts
                .next()
                .and_then(|i| i.strip_prefix('&'))
                .map(parse_id)
                .unwrap_or(0);
            let stripped = parts.next() == Some("stripped");
            self.doc = Some(Doc {
                class,
                id,
                stripped,
                line: number,
                ..Doc::default()
            });
            return;
        }
        let Some(mut doc) = self.doc.take() else { return };
        let indent = indent_of(text);
        let body = &text[indent..];
        if indent > 0 && !body.is_empty() {
            match doc.class {
                MONO_BEHAVIOUR => self.mono_line(&mut doc, indent, body, number),
                PREFAB_INSTANCE => instance_line(&mut doc, indent, body, number),
                _ => object_line(&mut doc, indent, body),
            }
        }
        self.doc = Some(doc);
    }

    fn mono_line(&mut self, doc: &mut Doc, indent: usize, body: &str, number: usize) {
        if doc.open_flow {
            if let Some(field) = doc.fields.last_mut() {
                field.value.push(' ');
                field.value.push_str(body);
                doc.open_flow = !balanced(&field.value);
            }
            return;
        }
        if indent == 2 {
            if let Some(item) = body.strip_prefix("- ") {
                if let Some(block) = doc.block.as_mut() {
                    block.items += 1;
                    if key_value(item).is_none() && block.scalars.len() < 4 {
                        block.scalars.push(item.to_string());
                    }
                }
                return;
            }
            let Some((key, value)) = key_value(body) else { return };
            end_block(doc);
            match key {
                "m_GameObject" => doc.game_object = file_id(value),
                "m_PrefabInstance" => doc.prefab_instance = file_id(value),
                "m_Script" => doc.script = guid_in(value),
                "m_Name" => doc.name = Some(unquote(value).to_string()),
                _ if HEADER_KEYS.contains(&key) => {}
                _ => {
                    doc.fields.push(Field {
                        name: key.to_string(),
                        value: value.to_string(),
                        line: number,
                    });
                    if value.is_empty() {
                        doc.block = Some(Block::default());
                    } else {
                        doc.open_flow = !balanced(value);
                    }
                }
            }
            return;
        }
        if let Some(block) = doc.block.as_mut() {
            block.nested = true;
        }
        let entry = body.strip_prefix("- ").unwrap_or(body);
        let Some((key, value)) = key_value(entry) else { return };
        match key {
            "m_Target" => {
                doc.call_target = file_id(value);
                doc.call_type = None;
            }
            "m_TargetAssemblyTypeName" => {
                let name = value.split(',').next().unwrap_or("").trim();
                doc.call_type = (!name.is_empty()).then(|| name.to_string());
            }
            "m_MethodName" if !value.trim().is_empty() => {
                let method = value.trim().to_string();
                if let Some(block) = doc.block.as_mut() {
                    let owner = doc.call_type.as_deref().map(|t| t.rsplit('.').next().unwrap_or(t));
                    block
                        .calls
                        .push(owner.map_or(format!("{method}()"), |o| format!("{o}.{method}()")));
                }
                self.events.push(RawEvent {
                    holder: doc.id,
                    method,
                    type_name: doc.call_type.clone(),
                    target: doc.call_target,
                    line: number,
                });
            }
            _ => {}
        }
    }

    fn end_doc(&mut self) {
        let Some(mut doc) = self.doc.take() else { return };
        if doc.game_object != 0 {
            self.owners.insert(doc.id, doc.game_object);
        }
        match doc.class {
            GAME_OBJECT if doc.stripped => {
                self.stripped_objects.insert(doc.id, doc.prefab_instance);
            }
            GAME_OBJECT => {
                self.names.insert(doc.id, doc.name.unwrap_or_default());
            }
            TRANSFORM | RECT_TRANSFORM => {
                self.transforms.insert(
                    doc.id,
                    Transform {
                        game_object: doc.game_object,
                        father: doc.father,
                        stripped: doc.stripped,
                        prefab_instance: doc.prefab_instance,
                    },
                );
            }
            MONO_BEHAVIOUR => {
                end_block(&mut doc);
                let Some(script) = doc.script else { return };
                self.scripts.insert(doc.id, script.clone());
                if !doc.stripped {
                    self.monos.push(Mono {
                        id: doc.id,
                        game_object: doc.game_object,
                        script,
                        name: doc.name.unwrap_or_default(),
                        line: doc.line,
                        fields: doc.fields,
                    });
                }
            }
            PREFAB_INSTANCE => {
                end_modification(&mut doc);
                let id = doc.id;
                for raw in doc.mods.drain(..) {
                    if raw.path == "m_Name" {
                        doc.instance.name.get_or_insert_with(|| unquote(&raw.value).to_string());
                    } else {
                        self.mods.push((id, raw));
                    }
                }
                self.instances.insert(id, doc.instance);
            }
            _ => {}
        }
    }

    fn finish(mut self) -> UnityFile {
        self.end_doc();
        let objects: HashMap<i64, i64> = self
            .transforms
            .iter()
            .filter(|(_, t)| !t.stripped)
            .map(|(&id, t)| (t.game_object, id))
            .collect();
        let mut file = UnityFile::default();
        let monos = std::mem::take(&mut self.monos);
        let mut holders = HashMap::new();
        for mono in monos {
            let object = if mono.game_object == 0 {
                mono.name.clone()
            } else {
                self.object_path(mono.game_object, &objects)
            };
            let fields = mono
                .fields
                .into_iter()
                .map(|f| Field {
                    value: self.local_value(&f.value),
                    ..f
                })
                .collect();
            holders.insert(mono.id, object.clone());
            file.components.insert(
                mono.id,
                Component {
                    script: mono.script.clone(),
                    object: object.clone(),
                },
            );
            file.uses.push(Use {
                script: mono.script,
                line: mono.line,
                object,
                fields,
                instance: false,
            });
        }
        for event in std::mem::take(&mut self.events) {
            file.events.push(EventCall {
                method: event.method,
                type_name: event.type_name,
                script: self.scripts.get(&event.target).cloned(),
                line: event.line,
                object: holders.get(&event.holder).cloned().unwrap_or_default(),
            });
        }
        file.mods = self.modifications();
        file
    }

    /// One modification per instance and object changed, with its fields.
    fn modifications(&mut self) -> Vec<Modification> {
        let mut out: Vec<Modification> = Vec::new();
        let mut index: HashMap<(i64, i64), usize> = HashMap::new();
        for (instance, raw) in std::mem::take(&mut self.mods) {
            let head = raw.path.split('.').next().unwrap_or("").to_string();
            if BUILT_IN_PROPERTIES.contains(&head.as_str()) || raw.prefab.is_empty() {
                continue;
            }
            let value = if raw.reference.is_empty() || file_id(&raw.reference) == 0 {
                raw.value
            } else {
                raw.reference
            };
            let rest = raw.path[head.len()..].trim_start_matches('.');
            let shown = if rest.is_empty() {
                value
            } else {
                format!("{} = {}", pretty_path(rest), value)
            };
            let field = Field {
                name: head,
                value: self.local_value(&shown),
                line: raw.line,
            };
            let at = *index.entry((instance, raw.target)).or_insert_with(|| {
                out.push(Modification {
                    prefab: raw.prefab.clone(),
                    target: raw.target,
                    line: raw.line,
                    object: self.instance_path(instance),
                    fields: Vec::new(),
                });
                out.len() - 1
            });
            let fields = &mut out[at].fields;
            match fields.iter_mut().find(|f| f.name == field.name) {
                Some(existing) => {
                    existing.value = clip(&format!("{}, {}", existing.value, field.value));
                }
                None => fields.push(field),
            }
        }
        out
    }

    /// A value with references to objects in this file named, other references left for later.
    fn local_value(&self, value: &str) -> String {
        if value.starts_with("{fileID: ") && !value.contains("guid:") {
            let id = file_id(value);
            if id != 0 {
                if let Some(name) = self.object_name(id) {
                    return name;
                }
            }
        }
        value.to_string()
    }

    fn object_name(&self, id: i64) -> Option<String> {
        let object = self.owners.get(&id).copied().unwrap_or(id);
        if let Some(name) = self.names.get(&object) {
            return Some(name.clone());
        }
        let instance = self
            .stripped_objects
            .get(&object)
            .or_else(|| self.transforms.get(&id).map(|t| &t.prefab_instance))?;
        Some(self.instance_name(*instance))
    }

    fn object_path(&self, game_object: i64, objects: &HashMap<i64, i64>) -> String {
        match objects.get(&game_object) {
            Some(&transform) => self.transform_path(transform),
            None => self.object_name(game_object).unwrap_or_default(),
        }
    }

    fn transform_path(&self, mut transform: i64) -> String {
        let mut names = Vec::new();
        for _ in 0..MAX_DEPTH {
            let Some(info) = self.transforms.get(&transform) else {
                break;
            };
            if info.stripped {
                // The root of a prefab instance: named by the instance, under the instance's parent.
                names.push(self.instance_name(info.prefab_instance));
                transform = self.instances.get(&info.prefab_instance).map_or(0, |i| i.parent);
            } else {
                names.push(self.names.get(&info.game_object).cloned().unwrap_or_default());
                transform = info.father;
            }
            if transform == 0 {
                break;
            }
        }
        names.reverse();
        names.join("/")
    }

    fn instance_name(&self, instance: i64) -> String {
        match self.instances.get(&instance) {
            Some(Instance { name: Some(name), .. }) => name.clone(),
            Some(info) => prefab_mark(&info.prefab, ""),
            None => String::new(),
        }
    }

    fn instance_path(&self, instance: i64) -> String {
        let parent = self.instances.get(&instance).map_or(0, |i| i.parent);
        let name = self.instance_name(instance);
        if parent == 0 {
            return name;
        }
        format!("{}/{name}", self.transform_path(parent))
    }
}

fn end_block(doc: &mut Doc) {
    let Some(block) = doc.block.take() else { return };
    let Some(field) = doc.fields.last_mut() else { return };
    field.value = if !block.calls.is_empty() {
        clip(&block.calls.join(", "))
    } else if block.items > 0 {
        let list = format!(
            "[{}]",
            block.scalars.iter().map(|s| pretty(s)).collect::<Vec<_>>().join(", ")
        );
        if block.scalars.len() == block.items && list.chars().count() <= MAX_VALUE_CHARS {
            list
        } else {
            format!("[{} item{}]", block.items, if block.items == 1 { "" } else { "s" })
        }
    } else if block.nested {
        "{…}".into()
    } else {
        "\"\"".into()
    };
}

/// GameObjects, Transforms and every other component: only what names and places objects.
fn object_line(doc: &mut Doc, indent: usize, body: &str) {
    if indent != 2 {
        return;
    }
    let Some((key, value)) = key_value(body) else { return };
    match key {
        "m_GameObject" => doc.game_object = file_id(value),
        "m_PrefabInstance" => doc.prefab_instance = file_id(value),
        "m_Father" => doc.father = file_id(value),
        "m_Name" if doc.class == GAME_OBJECT => doc.name = Some(unquote(value).to_string()),
        _ => {}
    }
}

fn end_modification(doc: &mut Doc) {
    if let Some(raw) = doc.modification.take() {
        doc.mods.push(raw);
    }
}

fn instance_line(doc: &mut Doc, indent: usize, body: &str, number: usize) {
    if let Some(raw) = doc.modification.as_mut() {
        if raw.prefab.is_empty() {
            if let Some(guid) = guid_in(body) {
                raw.prefab = guid;
            }
        }
    }
    let item = body.strip_prefix("- ");
    if doc.in_modifications && indent <= 4 && !item.is_some_and(|i| i.starts_with("target:")) {
        end_modification(doc);
        doc.in_modifications = false;
    }
    let Some((key, value)) = key_value(item.unwrap_or(body)) else {
        return;
    };
    match (indent, key) {
        (2, "m_SourcePrefab") => doc.instance.prefab = guid_in(value).unwrap_or_default(),
        (4, "m_TransformParent") => doc.instance.parent = file_id(value),
        (4, "m_Modifications") => doc.in_modifications = true,
        (4, "target") if doc.in_modifications || item.is_some() => {
            end_modification(doc);
            doc.in_modifications = true;
            doc.modification = Some(RawMod {
                target: file_id(value),
                prefab: guid_in(value).unwrap_or_default(),
                line: number,
                ..RawMod::default()
            });
        }
        (6, "propertyPath") => {
            if let Some(raw) = doc.modification.as_mut() {
                raw.path = unquote(value).to_string();
            }
        }
        (6, "value") => {
            if let Some(raw) = doc.modification.as_mut() {
                raw.value = value.trim().to_string();
            }
        }
        (6, "objectReference") => {
            if let Some(raw) = doc.modification.as_mut() {
                raw.reference = value.trim().to_string();
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const PLAYER_PREFAB: &str = include_str!("fixtures/unity/Assets/Prefabs/Player.prefab");
    pub const LEVEL_SCENE: &str = include_str!("fixtures/unity/Assets/Scenes/Level.unity");

    fn read(text: &str) -> UnityFile {
        parse(text.as_bytes()).unwrap().expect("text")
    }

    #[test]
    fn finds_monobehaviours_with_their_object_paths_and_fields() {
        let file = read(PLAYER_PREFAB);
        let uses: Vec<(&str, &str)> = file
            .uses
            .iter()
            .map(|u| (u.script.as_str(), u.object.as_str()))
            .collect();
        assert_eq!(
            uses,
            vec![
                ("2f4a5b6c7d8e9f001122334455667788", "Player"),
                ("9a8b7c6d5e4f30211203f4e5d6c7b8a9", "Player/Model/Hand"),
            ]
        );
        let fields: Vec<(&str, &str)> = file.uses[0]
            .fields
            .iter()
            .map(|f| (f.name.as_str(), f.value.as_str()))
            .collect();
        assert_eq!(
            fields,
            vec![
                ("speed", "4.5"),
                ("jumpHeight", "2"),
                (
                    "weapon",
                    "{fileID: 11400000, guid: 5e6f708192a3b4c5d6e7f8091a2b3c4d, type: 2}"
                ),
                ("hand", "Hand"),
                ("spawnPoint", "{fileID: 0}"),
                ("waypoints", "[2 items]"),
                ("tags", "[enemy, boss]"),
                ("stats", "{…}"),
                ("onDeath", "Player.Die(), GameManager.EndRound()"),
                ("onPickUp", "Grab()"),
                ("<Health>k__BackingField", "100"),
            ]
        );
        assert_eq!(file.uses[0].fields[0].line, 48);
        assert_eq!(file.uses[0].line, 36);
    }

    #[test]
    fn finds_unity_event_calls() {
        let file = read(PLAYER_PREFAB);
        let calls: Vec<(&str, Option<&str>, Option<&str>, &str)> = file
            .events
            .iter()
            .map(|e| {
                (
                    e.method.as_str(),
                    e.type_name.as_deref(),
                    e.script.as_deref(),
                    e.object.as_str(),
                )
            })
            .collect();
        assert_eq!(
            calls,
            vec![
                (
                    "Die",
                    Some("Sample.Player"),
                    Some("2f4a5b6c7d8e9f001122334455667788"),
                    "Player"
                ),
                ("EndRound", Some("Sample.GameManager"), None, "Player"),
                ("Grab", None, Some("9a8b7c6d5e4f30211203f4e5d6c7b8a9"), "Player"),
            ]
        );
    }

    #[test]
    fn names_prefab_instances_and_reads_their_modifications() {
        let file = read(LEVEL_SCENE);
        let uses: Vec<(&str, &str)> = file
            .uses
            .iter()
            .map(|u| (u.script.as_str(), u.object.as_str()))
            .collect();
        assert_eq!(uses, vec![("2f4a5b6c7d8e9f001122334455667788", "World/Spawn/Hero")]);
        let mods: Vec<(&str, i64, &str, Vec<(&str, &str)>)> = file
            .mods
            .iter()
            .map(|m| {
                let fields = m.fields.iter().map(|f| (f.name.as_str(), f.value.as_str())).collect();
                (m.prefab.as_str(), m.target, m.object.as_str(), fields)
            })
            .collect();
        assert_eq!(
            mods,
            vec![
                (
                    "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
                    1000000000000000014,
                    "World/Player (2)",
                    vec![("speed", "7"), ("waypoints", "size = 3, [0].x = 1.5")]
                ),
                (
                    "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
                    1000000000000000014,
                    "\u{1}0a1b2c3d4e5f60718293a4b5c6d7e8f9|\u{1}",
                    vec![("speed", "9")]
                ),
            ]
        );
        assert_eq!(
            file.uses[0].fields[1].value, "Player (2)",
            "a reference to a prefab instance's object"
        );
    }

    #[test]
    fn says_binary_files_are_not_text() {
        assert!(parse(&b"\x00\x00\x00\x00binary"[..]).unwrap().is_none());
    }

    #[test]
    fn prettifies_values() {
        assert_eq!(pretty("{x: 1, y: 2.5, z: 0}"), "(1, 2.5, 0)");
        assert_eq!(pretty("{r: 1, g: 0, b: 0, a: 1}"), "RGBA(1, 0, 0, 1)");
        assert_eq!(pretty("{fileID: 0}"), "None");
        assert_eq!(pretty("hello"), "hello");
    }
}
