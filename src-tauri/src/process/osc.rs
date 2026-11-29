//! Shell integration events: the VS Code style `OSC 633` sequences a shell prints around its prompt and the commands it runs.
//!
//! * `A`        a prompt starts (the shell is idle and waits for a command)
//! * `B`        the prompt ends
//! * `C`        a command starts to run
//! * `D;<code>` the command ended (with its exit code)
//! * `E;<text>` the command line (Kovra's own scripts send it as base64 so that it can hold any character)
//!
//! The scanner works on the output stream chunk by chunk; a sequence that is cut in two by a read is completed by the next one.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Osc {
    PromptStart,
    PromptEnd,
    CommandStart,
    CommandEnd(Option<i32>),
    CommandLine(String),
}

const START: &str = "\x1b]633;";
/// A sequence longer than this is not ours (a command line is the longest thing in one).
const MAX_SEQ: usize = 16 * 1024;

#[derive(Default)]
pub struct OscScanner {
    carry: String,
}

pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn parse(body: &str) -> Option<Osc> {
    let (kind, rest) = body.split_once(';').map_or((body, ""), |(k, r)| (k, r));
    match kind {
        "A" => Some(Osc::PromptStart),
        "B" => Some(Osc::PromptEnd),
        "C" => Some(Osc::CommandStart),
        "D" => Some(Osc::CommandEnd(rest.trim().parse().ok())),
        "E" => {
            let text = base64_decode(rest).and_then(|b| String::from_utf8(b).ok()).unwrap_or_else(|| rest.to_string());
            Some(Osc::CommandLine(text))
        }
        _ => None,
    }
}

impl OscScanner {
    /// The events in `chunk` (after whatever an earlier chunk left unfinished).
    pub fn feed(&mut self, chunk: &str) -> Vec<Osc> {
        self.carry.push_str(chunk);
        let mut out = vec![];
        let mut pos = 0;
        while let Some(i) = self.carry[pos..].find(START) {
            let body_at = pos + i + START.len();
            let rest = &self.carry[body_at..];
            // BEL or ST (ESC \) ends the sequence
            let end = rest.find('\x07').map(|k| (k, 1)).into_iter().chain(rest.find("\x1b\\").map(|k| (k, 2))).min_by_key(|(k, _)| *k);
            match end {
                Some((k, w)) => {
                    if let Some(ev) = parse(&rest[..k]) {
                        out.push(ev);
                    }
                    pos = body_at + k + w;
                }
                None => {
                    // unfinished: wait for more (unless it is absurdly long: then it is not ours)
                    if rest.len() > MAX_SEQ {
                        pos = body_at;
                        continue;
                    }
                    pos += i;
                    self.carry.drain(..pos);
                    return out;
                }
            }
        }
        // what is left may end in the beginning of a marker
        let tail = &self.carry[pos..];
        let keep = (1..START.len()).rev().find(|&n| tail.is_char_boundary(tail.len().saturating_sub(n)) && tail.len() >= n && tail.ends_with(&START[..n])).unwrap_or(0);
        let from = self.carry.len() - keep;
        self.carry.drain(..from);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_prompt_command_and_exit_events() {
        let mut s = OscScanner::default();
        let ev = s.feed("hi\x1b]633;A\x07PS C:\\> \x1b]633;B\x07\x1b]633;E;bnBtIHJ1biBkZXY=\x07\x1b]633;C\x07out\x1b]633;D;130\x07\x1b]633;A\x1b\\");
        assert_eq!(
            ev,
            [Osc::PromptStart, Osc::PromptEnd, Osc::CommandLine("npm run dev".into()), Osc::CommandStart, Osc::CommandEnd(Some(130)), Osc::PromptStart]
        );
        assert_eq!(s.feed("D without code \x1b]633;D\x07"), [Osc::CommandEnd(None)]);
        assert_eq!(s.feed("\x1b]633;D;-1073741510\x07"), [Osc::CommandEnd(Some(-1_073_741_510))]);
    }

    #[test]
    fn a_sequence_cut_by_a_read_is_completed_by_the_next_one() {
        let mut s = OscScanner::default();
        assert!(s.feed("abc\x1b]63").is_empty());
        assert!(s.feed("3;D;").is_empty());
        assert_eq!(s.feed("7\x07tail"), [Osc::CommandEnd(Some(7))]);
        assert!(s.feed("plain text \x1b").is_empty());
        assert_eq!(s.feed("]633;A\x07"), [Osc::PromptStart]);
        // other private sequences and unknown kinds are ignored
        assert!(s.feed("\x1b]0;title\x07\x1b]633;Z;x\x07\x1b]133;A\x07").is_empty());
    }

    #[test]
    fn command_lines_keep_any_character() {
        let mut s = OscScanner::default();
        let b64 = "5Lit5paHOyBlY2hvICIkeCI="; // 中文; echo "$x"
        assert_eq!(s.feed(&format!("\x1b]633;E;{b64}\x07")), [Osc::CommandLine("中文; echo \"$x\"".into())]);
        assert_eq!(base64_decode("aGk=").unwrap(), b"hi");
        assert!(base64_decode("a*b").is_none());
    }
}
