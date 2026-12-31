/// Rewrites an HLS `.m3u8` playlist so every relative/nested media URI and `URI="..."`
/// attribute (`#EXT-X-MAP`, `#EXT-X-MEDIA`, `#EXT-X-KEY`, etc.) carries `?token={token}&exp={exp}`.
pub fn rewrite_m3u8_with_token(playlist: &str, token: &str, exp: u64) -> String {
    let had_trailing_newline = playlist.ends_with('\n');
    let mut out_lines = Vec::new();

    for raw_line in playlist.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();

        if trimmed.is_empty() {
            out_lines.push(line.to_string());
        } else if trimmed.starts_with('#') {
            out_lines.push(rewrite_tag_uris(line, token, exp));
        } else {
            out_lines.push(append_token_query(trimmed, token, exp));
        }
    }

    // `split('\n')` yields a trailing empty element when `playlist` ends with `\n`.
    if had_trailing_newline && out_lines.last().is_some_and(|l| l.is_empty()) {
        out_lines.pop();
    }

    let mut result = out_lines.join("\n");
    if had_trailing_newline {
        result.push('\n');
    }
    result
}

fn rewrite_tag_uris(line: &str, token: &str, exp: u64) -> String {
    let mut result = String::with_capacity(line.len() + 64);
    let mut cursor = 0;

    while let Some(rel_idx) = line[cursor..].find("URI=\"") {
        let attr_start = cursor + rel_idx;
        let is_attr_boundary = attr_start == 0
            || matches!(
                line.as_bytes()[attr_start - 1],
                b',' | b':' | b' ' | b'\t'
            );

        let value_start = attr_start + 5; // len("URI=\"")
        if !is_attr_boundary {
            result.push_str(&line[cursor..value_start]);
            cursor = value_start;
            continue;
        }

        let Some(rel_end) = line[value_start..].find('"') else {
            break;
        };
        let value_end = value_start + rel_end;
        let uri = &line[value_start..value_end];

        result.push_str(&line[cursor..value_start]);
        if uri.is_empty() {
            result.push_str(uri);
        } else {
            result.push_str(&append_token_query(uri, token, exp));
        }
        result.push('"');
        cursor = value_end + 1;
    }

    result.push_str(&line[cursor..]);
    result
}

fn append_token_query(uri: &str, token: &str, exp: u64) -> String {
    if uri.is_empty() {
        return String::new();
    }

    let (base, fragment) = match uri.split_once('#') {
        Some((b, f)) => (b, Some(f)),
        None => (uri, None),
    };

    let mut out = String::with_capacity(uri.len() + token.len() + 24);
    out.push_str(base);
    if base.contains('?') {
        if !base.ends_with('?') && !base.ends_with('&') {
            out.push('&');
        }
    } else {
        out.push('?');
    }
    out.push_str(&format!("token={token}&exp={exp}"));

    if let Some(frag) = fragment {
        out.push('#');
        out.push_str(frag);
    }

    out
}
