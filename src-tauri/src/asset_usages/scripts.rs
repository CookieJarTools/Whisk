//! Class and struct declarations in C# files, enough to tell which classes are scripts and which
//! derive from which: `public sealed class Player : MonoBehaviour`.

use std::sync::LazyLock;

use regex::Regex;

pub struct ClassDecl {
    pub name: String,
    pub namespace: String,
    /// Base class and interfaces by simple name, without type arguments: `Singleton<Game>` is `Singleton`.
    pub bases: Vec<String>,
}

impl ClassDecl {
    pub fn full_name(&self) -> String {
        if self.namespace.is_empty() {
            self.name.clone()
        } else {
            format!("{}.{}", self.namespace, self.name)
        }
    }
}

static DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^\s*(?:\[[^\]]*\]\s*)*",
        r"(?:(?:public|internal|private|protected|static|abstract|sealed|partial|unsafe|readonly|ref|new|file)\s+)*",
        r"(?:class|struct|record(?:\s+class|\s+struct)?)\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*(?:\([^)]*\))?",
        r"\s*(?::(.*)|[{;].*|where\b.*)?$",
    ))
    .unwrap()
});
static NAMESPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*namespace\s+([A-Za-z_][\w.]*)").unwrap());

pub fn scan(text: &str) -> Vec<ClassDecl> {
    let mut found = Vec::new();
    let mut namespace = String::new();
    let lines: Vec<&str> = text.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("//") || trimmed.starts_with('*') {
            continue;
        }
        if let Some(c) = NAMESPACE.captures(line) {
            namespace = c[1].to_string();
            continue;
        }
        let Some(c) = DECLARATION.captures(line) else { continue };
        // A base list can start on the next line.
        let next = lines[i + 1..].iter().find(|l| !l.trim().is_empty()).map(|l| l.trim());
        let list = match c.get(2) {
            Some(list) => list.as_str(),
            None => next.and_then(|l| l.strip_prefix(':')).unwrap_or(""),
        };
        found.push(ClassDecl {
            name: c[1].to_string(),
            namespace: namespace.clone(),
            bases: bases(list),
        });
    }
    found
}

/// `Base<T>, IFoo where T : class {` as `["Base", "IFoo"]`.
pub fn bases(list: &str) -> Vec<String> {
    let list = list.split(['{', '/']).next().unwrap_or("");
    let list = list.split(" where ").next().unwrap_or("");
    let mut out = Vec::new();
    let mut depth = 0;
    let mut current = String::new();
    for ch in list.chars().chain([',']) {
        match ch {
            '<' => depth += 1,
            '>' => depth -= 1,
            ',' if depth == 0 => {
                let name = current.trim().rsplit('.').next().unwrap_or("").trim().to_string();
                if !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || c == '_') {
                    out.push(name);
                }
                current.clear();
            }
            _ if depth == 0 => current.push(ch),
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(text: &str) -> Vec<(String, String, Vec<String>)> {
        scan(text)
            .into_iter()
            .map(|c| (c.full_name(), c.namespace, c.bases))
            .collect()
    }

    #[test]
    fn finds_classes_with_namespaces_and_bases() {
        let text = concat!(
            "using UnityEngine;\n\nnamespace Game.Combat\n{\n    [RequireComponent(typeof(Rigidbody))]\n",
            "    public sealed class Player : UnityEngine.MonoBehaviour, IDamageable\n",
            "    {\n        private struct Hit { }\n    }\n\n",
            "    public abstract class Singleton<T> : MonoBehaviour where T : Singleton<T> { }\n",
            "    // class NotThis : Base\n    public class Boss\n        : Enemy<Player>, IBoss\n    {\n    }\n}\n",
        );
        assert_eq!(
            summary(text),
            vec![
                (
                    "Game.Combat.Player".into(),
                    "Game.Combat".into(),
                    vec!["MonoBehaviour".into(), "IDamageable".into()]
                ),
                ("Game.Combat.Hit".into(), "Game.Combat".into(), vec![]),
                (
                    "Game.Combat.Singleton".into(),
                    "Game.Combat".into(),
                    vec!["MonoBehaviour".into()]
                ),
                (
                    "Game.Combat.Boss".into(),
                    "Game.Combat".into(),
                    vec!["Enemy".into(), "IBoss".into()]
                ),
            ]
        );
    }

    #[test]
    fn reads_file_scoped_namespaces_and_structs() {
        let text = concat!(
            "namespace Hello;\n\npublic sealed class Firefly : Behaviour\n{\n}\n\n",
            "public struct Spin : IComponent { public float Speed; }\n",
        );
        assert_eq!(
            summary(text),
            vec![
                ("Hello.Firefly".into(), "Hello".into(), vec!["Behaviour".into()]),
                ("Hello.Spin".into(), "Hello".into(), vec!["IComponent".into()]),
            ]
        );
    }
}
