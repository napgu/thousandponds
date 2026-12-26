//! No host filesystem access. Treat both owner input and guest replies as
//! untrusted manifests, and build the downloadable archive on this side.
use super::Guest;
use base64::{Engine, engine::general_purpose::STANDARD};
use icu_normalizer::ComposingNormalizer;
use icu_properties::{CodePointMapData, props::GeneralCategory};
use serde_json::{Value, json};
use std::collections::HashMap;

const PATH: &str = "请使用安全的相对路径，不能包含隐藏项、构建目录或系统保留名。";
const CONFLICT: &str = "项目包含重复路径、大小写冲突或同名的文件与目录。";
const FORMAT: &str = "项目清单无效，仅支持 UTF-8 文本文件。";
const SIZE: &str = "请选择 1 至 128 个文本文件，每个最多 64 KiB，合计最多 512 KiB。";

pub(super) fn import(guest: &Guest, path: &str, files: Value) -> Result<Value, String> {
    validate(path, &files)?;
    let result = guest.call(json!({"op":"import_tree", "path":path, "files":files}))?;
    if !result.is_null() {
        return Err("未能确认目录导入结果，请检查环境工作区。".into());
    }
    Ok(json!({"ok":true}))
}

pub(super) fn export(guest: &Guest, path: &str) -> Result<Value, String> {
    component(path, true)?;
    let files = guest.call(json!({"op":"export_tree", "path":path}))?;
    let entries = validate(path, &files)?;
    let data = STANDARD.encode(zip(&entries));
    Ok(json!({"ok":true, "files":files, "data":data}))
}

// Keep the original UTF-8 spelling in the archive. Check compatibility
// normalization too, so width variants cannot hide separators or device names.
fn component(name: &str, directory: bool) -> Result<String, String> {
    use GeneralCategory as Category;
    let categories = CodePointMapData::<GeneralCategory>::new();
    let unsafe_name = |name: &str| {
        name.is_empty()
            || name.len() > 255
            || name.starts_with(['.', ' '])
            || name.ends_with(['.', ' '])
            || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
            || name.chars().any(|c| {
                c != ' '
                    && matches!(
                        categories.get(c),
                        Category::Control
                            | Category::Format
                            | Category::PrivateUse
                            | Category::Unassigned
                            | Category::SpaceSeparator
                            | Category::LineSeparator
                            | Category::ParagraphSeparator
                    )
            })
    };
    if unsafe_name(name) {
        return Err(PATH.into());
    }
    let normalizer = ComposingNormalizer::new_nfkc();
    let normalized = normalizer.normalize_iter(name.chars()).collect::<String>();
    if unsafe_name(&normalized) {
        return Err(PATH.into());
    }
    // Lowercase first to also expand uppercase sharp S on the uppercase pass.
    let folded: String = normalizer
        .normalize_iter(
            normalized
                .chars()
                .flat_map(char::to_lowercase)
                .flat_map(char::to_uppercase),
        )
        .collect();
    let stem = folded.split('.').next().unwrap_or_default().trim_end();
    let device = matches!(stem, "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
        });
    if device
        || (directory
            && matches!(
                folded.as_str(),
                "__PYCACHE__" | "NODE_MODULES" | "TARGET" | "DIST" | "BUILD" | "VENV"
            ))
    {
        return Err(PATH.into());
    }
    Ok(folded)
}

struct Entry<'a> {
    name: String,
    bytes: &'a [u8],
}

fn validate<'a>(root: &str, files: &'a Value) -> Result<Vec<Entry<'a>>, String> {
    component(root, true)?;
    let files = files.as_array().ok_or(FORMAT)?;
    if !(1..=128).contains(&files.len()) {
        return Err(SIZE.into());
    }
    let mut names = HashMap::new();
    let mut entries = Vec::with_capacity(files.len());
    let mut total = 0;
    for file in files {
        if !file.as_object().is_some_and(|v| v.len() == 2) {
            return Err(FORMAT.into());
        }
        let path = file["path"].as_str().ok_or(FORMAT)?;
        let text = file["content"].as_str().ok_or(FORMAT)?;
        if path.len() > 512 {
            return Err(PATH.into());
        }
        total += text.len();
        if text.len() > 64 * 1024 || total > 512 * 1024 {
            return Err(SIZE.into());
        }
        if text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
        {
            return Err(FORMAT.into());
        }
        // Track every ancestor. "A/x" and "a/y" must not silently merge,
        // nor may an implicit directory replace an earlier regular file.
        let mut prefix = String::new();
        let mut parts = path.split('/').enumerate().peekable();
        while let Some((depth, name)) = parts.next() {
            if depth >= 16 {
                return Err(PATH.into());
            }
            let directory = parts.peek().is_some();
            prefix.push('/');
            prefix.push_str(&component(name, directory)?);
            if let Some(prior) = names.insert(prefix.clone(), (name, directory))
                && (!directory || prior != (name, true))
            {
                return Err(CONFLICT.into());
            }
        }
        entries.push(Entry {
            name: format!("{root}/{path}"),
            bytes: text.as_bytes(),
        });
    }
    Ok(entries)
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ if crc & 1 == 0 { 0 } else { 0xedb8_8320 };
        }
    }
    !crc
}

// ZIP32, stored files only. No caller-controlled attributes, symlinks, extra
// fields, timestamps or overrides for the names in the two headers. The
// manifest bounds keep names under 769 bytes and the archive below 1 MiB.
fn zip(entries: &[Entry<'_>]) -> Vec<u8> {
    fn words(out: &mut Vec<u8>, fields: &[u16]) {
        for n in fields {
            out.extend(n.to_le_bytes());
        }
    }
    fn dwords(out: &mut Vec<u8>, fields: &[u32]) {
        for n in fields {
            out.extend(n.to_le_bytes());
        }
    }
    let mut body = Vec::new();
    let mut index = Vec::new();
    for entry in entries {
        let offset = body.len() as u32;
        let size = entry.bytes.len() as u32;
        let crc = crc32(entry.bytes);
        dwords(&mut body, &[0x0403_4b50]);
        dwords(&mut index, &[0x0201_4b50]);
        words(&mut index, &[20]); // DOS creator, version 2.0
        for header in [&mut body, &mut index] {
            words(header, &[20, 0x0800, 0, 0, 0x0021]); // UTF-8, stored, 1980-01-01
            dwords(header, &[crc, size, size]);
            words(header, &[entry.name.len() as u16, 0]);
        }
        words(&mut index, &[0, 0, 0]);
        dwords(&mut index, &[0x20, offset]); // regular DOS archive file
        index.extend_from_slice(entry.name.as_bytes());
        body.extend_from_slice(entry.name.as_bytes());
        body.extend_from_slice(entry.bytes);
    }
    let count = entries.len() as u16;
    let offset = body.len() as u32;
    body.extend_from_slice(&index);
    dwords(&mut body, &[0x0605_4b50]);
    words(&mut body, &[0, 0, count, count]);
    dwords(&mut body, &[index.len() as u32, offset]);
    words(&mut body, &[0]);
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(names: &[&str]) -> Value {
        Value::Array(
            names
                .iter()
                .map(|path| json!({"path":path,"content":""}))
                .collect(),
        )
    }

    #[test]
    fn paths_are_relative_on_both_platforms_and_after_normalization() {
        for name in [
            "",
            ".",
            "..",
            "a.",
            "a ",
            " .",
            ".ssh",
            "x:y",
            "a\\b",
            "x*",
            "aux.txt",
            "nul",
            "CoN .txt",
            "conin$",
            "ConOut$.txt",
            "COM¹.py",
            "lpt9",
            "a\u{202e}b",
            "x\n",
            "x\u{200b}y",
            "a／b",
            "＼",
            "．git",
            "ＮＵＬ",
            "…",
        ] {
            assert!(validate(name, &manifest(&["file"])).is_err(), "{name:?}");
            assert!(
                validate("root", &manifest(&[&format!("src/{name}")])).is_err(),
                "{name:?}"
            );
        }
        for name in [
            "node_modules",
            "TARGET",
            "dist",
            "Build",
            "VENV",
            "__pycache__",
        ] {
            assert!(validate(name, &manifest(&["a"])).is_err());
            assert!(validate("root", &manifest(&[&format!("{name}/a")])).is_err());
        }
        for path in [
            "/etc/file",
            "a/../etc",
            "c:/host",
            "//share/a",
            "x//y",
            "x/",
        ] {
            assert!(validate("root", &manifest(&[path])).is_err());
        }
        assert!(validate("dir/file", &manifest(&["a"])).is_err());
    }

    #[test]
    fn ambiguous_ancestors_are_rejected_in_either_order() {
        for (a, b) in [
            ("a", "a"),
            ("A", "a"),
            ("a", "a/b"),
            ("SRC/a", "src/b"),
            ("x/F", "x/f/y"),
            ("ä.txt", "a\u{308}.txt"),
            ("ß", "ss"),
            ("Ｆ", "f"),
        ] {
            for pair in [[a, b], [b, a]] {
                assert!(validate("root", &manifest(&pair)).is_err(), "{pair:?}");
            }
        }
        assert!(validate("文 件", &manifest(&["src/a", "src/b", "src/sub/a"])).is_ok());
    }

    #[test]
    fn limits_count_utf8_bytes_and_reject_non_text_or_extra_fields() {
        for files in [
            json!(null),
            json!([]),
            json!([{"path":"x","content":"","link":"/"}]),
            json!([{"path":"x","content":42}]),
            json!([{"path":"x","content":"\0"}]),
            json!([{"path":"x","content":"a\u{0085}b"}]),
        ] {
            assert!(validate("project", &files).is_err());
        }
        let segment = "文".repeat(85);
        let path = format!("{segment}/{segment}");
        assert!(validate(&segment, &manifest(&[&path])).is_ok());
        assert!(validate("root", &manifest(&[&format!("{path}/a")])).is_err());
        assert!(validate("root", &manifest(&[&format!("{segment}x")])).is_err());
        assert!(validate("root", &manifest(&[&format!("{}a", "d/".repeat(15))])).is_ok());
        assert!(validate("root", &manifest(&[&format!("{}a", "d/".repeat(16))])).is_err());
        let mut files: Value = (0..128)
            .map(|i| json!({"path":i.to_string(),"content":""}))
            .collect();
        for i in 0..8 {
            files[i]["content"] = json!("读".repeat(21845) + "\t");
        }
        assert!(validate("root", &files).is_ok());
        files[8]["content"] = json!("x");
        assert!(validate("root", &files).is_err());
        files[0]["content"] = json!("");
        files[1]["content"] = json!("读".repeat(21846));
        assert!(validate("root", &files).is_err());
        files[1]["content"] = json!("");
        files
            .as_array_mut()
            .unwrap()
            .push(json!({"path":"last","content":""}));
        assert!(validate("root", &files).is_err());
    }

    fn archive() -> Vec<u8> {
        let files =
            json!([{"path":"src/文.txt","content":"甲\r\n乙\t"}, {"path":"empty","content":""}]);
        zip(&validate("项目", &files).unwrap())
    }

    #[test]
    fn zip_uses_stored_utf8_entries_and_a_bounded_directory() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        let bytes = archive();
        assert_eq!(&bytes[..10], b"PK\x03\x04\x14\0\0\x08\0\0");
        assert!(bytes[30..].starts_with("项目/src/文.txt甲\r\n乙\t".as_bytes()));
        let end = bytes.len() - 22;
        assert_eq!(&bytes[end..end + 12], b"PK\x05\x06\0\0\0\0\x02\0\x02\0");
        let word = |i| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap()) as usize;
        let central = word(end + 16);
        assert_eq!(central + word(end + 12), end);
        assert_eq!(&bytes[central..central + 4], b"PK\x01\x02");
        assert_eq!(word(central + 42), 0);
    }

    #[test]
    #[ignore = "requires Python 3's independent ZIP reader"]
    fn python_zipfile_reads_every_entry() {
        use std::{
            io::Write,
            process::{Command, Stdio},
        };
        let mut child = Command::new(if cfg!(windows) { "python" } else { "python3" })
            .args([
                "-ISB",
                "-c",
                r#"
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    assert z.testzip() is None
    assert z.namelist() == ['项目/src/文.txt', '项目/empty']
    assert z.read('项目/src/文.txt') == '甲\r\n乙\t'.encode()
    assert z.read('项目/empty') == b''
    assert all(f.compress_type == zipfile.ZIP_STORED and f.flag_bits == 0x800 for f in z.infolist())
"#,
            ])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(&archive()).unwrap();
        assert!(child.wait().unwrap().success());
    }
}
