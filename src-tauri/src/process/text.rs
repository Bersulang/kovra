//! Plain text out of what a terminal prints: the lines for the log file, the ready-log matcher and the error banner.
//!
//! The stream has colours, cursor movements, `\r` redraws and the shell integration sequences in it. This keeps the
//! text, ends a line at `\n` (or when the cursor is moved down to another row), lets a `\r` or `ESC[1G` start the line over,
//! and drops everything else. It is deliberately simple: the window shows the real terminal, this is the record on disk.

#[derive(Default)]
pub struct TextCollector {
    line: String,
    /// A carriage return happened and nothing was printed since: the next text replaces the line.
    cr: bool,
    /// An escape sequence that the last chunk did not finish.
    pending: String,
    /// Row the cursor is on (conpty paints by position). 0: not known.
    row: u32,
    /// Height of the terminal (0: not known): a line break on the last row leaves the cursor there.
    rows: u32,
    /// Width of the terminal in cells (0: not known). Older versions of ConPTY end every wrapped row with a line break of their own, so a
    /// break after a full row can be the end of a line or the middle of one: see [`TextCollector::wrapped_here`].
    cols: usize,
    /// A newer ConPTY: a line break always ends a line, unless the cursor is put back onto the end of that row right after it
    /// ([`TextCollector::csi`], `H`): the last character comes again then, and what follows it is the rest of a line that wrapped.
    new_conpty: bool,
    /// The line that the break just before ended, as it was.
    ended: Option<String>,
    /// The cursor is on the last row of the screen, so every line break scrolls. ConPTY then hands on the `\n` of a break by itself,
    /// apart from the `\r`, which it does nowhere else. Not known any more once the cursor was put somewhere.
    scrolling: bool,
    /// The last chunk ended with a `\r`.
    cr_cut: bool,
    /// The command line that was typed last. It is complete where it ends, also when that is the end of a row.
    typed: String,
    /// A backspace came right after a full row. The cursor only stepped back onto the last character, which is still there: the
    /// next text replaces it, a line break leaves it.
    on_last: bool,
}

/// Cells a character takes in a terminal.
fn cell_width(c: char) -> usize {
    let u = c as u32;
    if u < 0x1100 {
        return 1;
    }
    let wide = (0x1100..=0x115f).contains(&u)
        || (0x2e80..=0xa4cf).contains(&u)
        || (0xac00..=0xd7a3).contains(&u)
        || (0xf900..=0xfaff).contains(&u)
        || (0xfe30..=0xfe6f).contains(&u)
        || (0xff00..=0xff60).contains(&u)
        || (0xffe0..=0xffe6).contains(&u)
        || (0x1f300..=0x1faff).contains(&u)
        || (0x20000..=0x3fffd).contains(&u);
    if wide { 2 } else { 1 }
}

/// Maximum bytes buffered for an incomplete escape sequence before dropping it.
const MAX_PENDING: usize = 16 * 1024;

impl TextCollector {
    pub fn set_size(&mut self, cols: usize, rows: u32) {
        if self.rows == 0 && self.row == 0 && rows > 0 {
            // (a new terminal: the cursor is in its first row)
            self.row = 1;
        }
        self.cols = cols;
        self.rows = rows;
    }

    /// The build number of Windows (`None`: another system): from 21376 on ConPTY wraps rows in another way.
    pub fn set_windows_build(&mut self, build: Option<u32>) {
        self.new_conpty = build.is_some_and(|b| b >= 21376);
    }

    pub fn set_typed(&mut self, line: &str) {
        if self.typed != line {
            self.typed = line.to_string();
        }
    }

    /// The row the line is on is filled to its end.
    fn row_full(&self) -> bool {
        self.cols > 0 && !self.line.is_empty() && self.line.chars().map(cell_width).sum::<usize>().is_multiple_of(self.cols)
    }

    /// The row is full and a line break comes: is it only the wrap of a line that goes on in the next row? What an older ConPTY sends tells
    /// most of the time. On the last row of the screen a wrap has a backspace in front of the break, and the end of a line has none. Above the
    /// last row both look the same, except that nothing follows the end of a line at once (`feed` looks at that).
    fn wrapped_here(&self) -> bool {
        cfg!(windows) && !self.new_conpty && self.row_full() && !self.typed_ends_here() && (self.on_last || !self.scrolling)
    }

    fn save_pending(&mut self, tail: &str) {
        if tail.len() <= MAX_PENDING {
            self.pending = tail.to_string();
        }
    }

    /// Lines that were completed by `chunk`.
    pub fn feed(&mut self, chunk: &str) -> Vec<String> {
        let mut out = vec![];
        if std::mem::take(&mut self.cr_cut) && chunk.starts_with('\n') {
            self.scrolling = true;
        }
        let mut input = std::mem::take(&mut self.pending);
        input.push_str(chunk);
        self.cr_cut = input.ends_with('\r');
        // the last thing was a break after a full row that was taken for a wrap, without the backspace that makes it one for certain
        let mut open_break = false;
        let mut it = input.char_indices().peekable();
        while let Some((i, c)) = it.next() {
            open_break = false;
            let ended = self.ended.take();
            match c {
                '\x1b' => {
                    let rest = &input[i + 1..];
                    match rest.chars().next() {
                        None => {
                            self.save_pending(&input[i..]);
                            return out;
                        }
                        Some('[') => {
                            // CSI: parameters, intermediates, a final byte in @..~
                            let body = &rest[1..];
                            match body.find(|ch: char| ('@'..='~').contains(&ch)) {
                                None => {
                                    self.save_pending(&input[i..]);
                                    return out;
                                }
                                Some(k) => {
                                    let fin = body[k..].chars().next().unwrap_or('m');
                                    self.csi(&body[..k], fin, ended, &mut out);
                                    let skip = 2 + k + 1;
                                    while it.peek().is_some_and(|(j, _)| *j < i + skip) {
                                        it.next();
                                    }
                                }
                            }
                        }
                        Some(']') => {
                            // OSC: up to BEL or ST
                            let body = &rest[1..];
                            let end = body.find('\x07').map(|k| k + 1).into_iter().chain(body.find("\x1b\\").map(|k| k + 2)).min();
                            match end {
                                None => {
                                    self.save_pending(&input[i..]);
                                    return out;
                                }
                                Some(k) => {
                                    let skip = 2 + k;
                                    while it.peek().is_some_and(|(j, _)| *j < i + skip) {
                                        it.next();
                                    }
                                }
                            }
                        }
                        Some(_) => {
                            it.next();
                        }
                    }
                }
                '\r' => self.cr = true,
                '\n' => {
                    if self.wrapped_here() {
                        open_break = !self.on_last;
                    } else {
                        self.ended = Some(self.line.clone());
                        self.finish(&mut out);
                    }
                    self.on_last = false;
                    self.cr = false;
                    self.row = if self.rows > 0 { (self.row + 1).min(self.rows) } else { self.row + 1 };
                }
                '\x08' if !self.on_last && self.row_full() => self.on_last = true,
                '\x08' => {
                    if std::mem::take(&mut self.on_last) {
                        self.line.pop();
                    }
                    self.line.pop();
                }
                c if (c as u32) < 0x20 && c != '\t' => {}
                c => {
                    if self.cr {
                        self.line.clear();
                        self.cr = false;
                    } else if self.on_last {
                        self.line.pop();
                    }
                    self.on_last = false;
                    self.line.push(c);
                }
            }
        }
        // (a wrap comes in one piece with the text it was made for)
        if open_break {
            self.finish(&mut out);
        }
        self.ended = None;
        out
    }

    fn typed_ends_here(&self) -> bool {
        !self.typed.is_empty() && self.line.ends_with(&self.typed)
    }

    fn finish(&mut self, out: &mut Vec<String>) {
        out.push(self.line.trim_end().to_string());
        self.line.clear();
    }

    /// `ended`: the line that the character just before this sequence, a line break, has ended (it is the last one of `out`).
    fn csi(&mut self, params: &str, fin: char, ended: Option<String>, out: &mut Vec<String>) {
        if fin != 'm' {
            self.on_last = false;
        }
        if matches!(fin, 'H' | 'f' | 'A' | 'J') {
            self.scrolling = false;
        }
        let num = |s: &str, d: u32| s.split(';').next().and_then(|p| p.parse().ok()).unwrap_or(d);
        match fin {
            // position the cursor: another row below ends the line, the same row starts it over
            'H' | 'f' => {
                let mut p = params.split(';');
                let row = p.next().and_then(|r| r.parse::<u32>().ok()).unwrap_or(1);
                let col = p.next().and_then(|c| c.parse::<u32>().ok()).unwrap_or(1);
                // (a wide character begins one cell before the end)
                if let Some(line) = ended.filter(|l| self.new_conpty && !l.is_empty() && self.cols > 2 && col as usize + 1 >= self.cols) {
                    out.pop();
                    self.line = line;
                    self.on_last = true;
                    return;
                }
                if row > self.row && self.row != 0 {
                    // (the line is over also when its row is full: a wrapped row goes on after a line break, never by position)
                    if !self.line.trim().is_empty() {
                        self.finish(out);
                    }
                    self.cr = false;
                } else if row == self.row || self.row == 0 {
                    if col <= 1 {
                        self.cr = true;
                    }
                } else {
                    // painting a row above the last one: a redraw, not new output
                    self.line.clear();
                    self.cr = false;
                }
                self.row = row;
            }
            'G' if num(params, 1) <= 1 => self.cr = true,
            // cursor forward: blanks
            'C' => self.line.extend(std::iter::repeat_n(' ', num(params, 1).min(500) as usize)),
            // erase the line
            'K' if matches!(params, "2" | "1") => self.line.clear(),
            'J' if matches!(params, "2" | "3") => {
                self.line.clear();
                self.row = 0;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(chunks: &[&str]) -> Vec<String> {
        let mut c = TextCollector::default();
        chunks.iter().flat_map(|x| c.feed(x)).collect()
    }

    #[test]
    fn colours_and_integration_sequences_are_dropped_and_lines_end_at_newlines() {
        assert_eq!(all(&["\x1b[32mhello\x1b[0m\r\nworld\r\n"]), ["hello", "world"]);
        assert_eq!(all(&["a\x1b]633;A\x07b\x1b]0;title\x07c\r\n"]), ["abc"]);
        assert_eq!(all(&["中文 ok\r\n"]), ["中文 ok"]);
    }

    #[test]
    fn a_carriage_return_starts_the_line_over_but_crlf_does_not() {
        assert_eq!(all(&["下载 10%\r下载 50%\r下载 100%\r\n"]), ["下载 100%"]);
        assert_eq!(all(&["abc\r\n"]), ["abc"]);
        assert_eq!(all(&["x\r\x1b[2Ky\r\n"]), ["y"]);
    }

    #[test]
    fn sequences_and_lines_cut_by_a_read_are_joined() {
        assert_eq!(all(&["foo\x1b[3", "2mbar\r", "\nbaz\x1b", "]0;t", "\x07\r\n"]), ["foobar", "baz"]);
        assert_eq!(all(&["par", "tial\r\n"]), ["partial"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_line_that_the_terminal_wrapped_is_joined() {
        let mut c = TextCollector::default();
        c.set_size(10, 0);
        let mut out = vec![];
        for chunk in ["abcdefghij\r\nklmno\r\n", "0123456789\r\n0123456789\r\nend\r\n", "中文中文中\r\nx\r\n"] {
            out.extend(c.feed(chunk));
        }
        assert_eq!(out, ["abcdefghijklmno", "01234567890123456789end", "中文中文中x"]);
        // on the last row of the screen: a backspace, then the break
        for chunk in ["ab\r", "\n", "0123456789\x08", "\r\nxyz\r", "\n", "0123456789\x08\r\n0123456789\x08\r\nend\r", "\n"] {
            out.extend(c.feed(chunk));
        }
        assert_eq!(out[3..], ["ab", "0123456789xyz", "01234567890123456789end"]);
        // without a width every row is a line
        assert_eq!(all(&["abcdefghij\r\nklmno\r\n"]), ["abcdefghij", "klmno"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_printed_line_that_fills_the_row_is_a_line_of_its_own() {
        let fed = |build: Option<u32>, chunks: &[&str]| {
            let mut c = TextCollector::default();
            c.set_size(10, 0);
            c.set_windows_build(build);
            chunks.iter().flat_map(|x| c.feed(x)).collect::<Vec<_>>()
        };
        // above the last row: nothing follows at once
        assert_eq!(fed(Some(19045), &["0123456789\r\n", "next\r\n"]), ["0123456789", "next"]);
        // on the last row: no backspace, whatever follows (also when the two characters of a later break are not apart)
        assert_eq!(fed(Some(19045), &["ab\r", "\n", "0123456789\r", "\nnext\r", "\n0123456789\r\nend\r", "\n"]), ["ab", "0123456789", "next", "0123456789", "end"]);
        // the screen was cleared: above the last row again
        assert_eq!(fed(Some(19045), &["ab\r", "\n", "\x1b[2J\x1b[H", "0123456789\r\nxyz\r\n"]), ["ab", "0123456789xyz"]);
        // rows that wrap without a break
        assert_eq!(fed(Some(22631), &["0123456789\r\nnext\r\n0123456789wrapped\r\n"]), ["0123456789", "next", "0123456789wrapped"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_newer_conpty_puts_the_cursor_where_the_line_goes_on() {
        let mut c = TextCollector::default();
        c.set_size(10, 4);
        c.set_windows_build(Some(26100));
        let mut out = vec![];
        // as Windows 11 (26100) sends it; the last row is the fourth
        for chunk in ["fill\r\nfill\r\nfill\r\nfill\r", "\n", "012345678 \x1b[4;1H", "\n", "0123456789\x1b[4;1H\n0123456789\r\n\x1b[3;10H9ab\r\n", "0123456789\r\n\x1b[3;10H9abcdefghij\r\n\x1b[3;10Hjkl\x1b[4;1H", "\n中文中文中\r\n\x1b[3;9H中x\r", "\nend\r\n"] {
            out.extend(c.feed(chunk));
        }
        assert_eq!(out[4..], ["012345678", "0123456789", "0123456789ab", "0123456789abcdefghijkl", "中文中文中x", "end"]);
    }

    /// What this system's ConPTY really sends for lines of every length around the width, in bursts and one by one.
    #[cfg(windows)]
    #[test]
    fn lines_that_a_real_terminal_shows_come_back_as_they_were_printed() {
        use portable_pty::{CommandBuilder, PtySize, native_pty_system};
        use std::io::{Read, Write};
        const COLS: u16 = 40;
        let lens = [5, 39, 40, 41, 47, 80, 83, 40, 40, 120, 12, 80, 40, 3];
        let lines: Vec<String> = (0..84).map(|i| format!("{i:03}_{}", "abcdefghijklmnopqrstuvwxyz".repeat(5)).chars().take(lens[i % lens.len()]).collect()).collect();
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("lines.txt"), lines.join("\n")).unwrap();
        // (the first lines only bring the cursor to the last row: above it a burst cannot be told apart by an older ConPTY)
        let script = "const l=require('fs').readFileSync('lines.txt','utf8').split('\\n');const w=(m)=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,m);\
            for(let i=0;i<20;i++)console.log('fill');w(300);\
            for(let i=0;i<l.length;){const n=[1,1,4,9][i%4];process.stdout.write(l.slice(i,i+n).join('\\n')+'\\n');i+=n;w(i%3?15:0)}console.log('END');w(500)";
        std::fs::write(d.path().join("print.js"), script).unwrap();
        let pair = native_pty_system().openpty(PtySize { rows: 12, cols: COLS, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut cmd = CommandBuilder::new("node");
        cmd.arg("print.js");
        cmd.cwd(d.path());
        // (no Node here: nothing to look at)
        let Ok(mut child) = pair.slave.spawn_command(cmd) else { return };
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                if text.contains("\x1b[6n") {
                    let _ = writer.write_all(b"\x1b[1;1R").and_then(|_| writer.flush());
                }
                if tx.send(text).is_err() {
                    break;
                }
            }
        });
        let mut c = TextCollector::default();
        c.set_size(COLS as usize, 12);
        c.set_windows_build(crate::appinfo::windows_build());
        let mut got: Vec<String> = vec![];
        let mut raw = vec![];
        while !got.iter().any(|l| l == "END") {
            let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_secs(30)) else { break };
            got.extend(c.feed(&chunk));
            raw.push(chunk);
        }
        let _ = child.kill();
        let from = got.iter().position(|l| l.starts_with("000_")).unwrap_or_else(|| panic!("{raw:?}"));
        assert_eq!(got[from..got.len() - 1], lines, "{raw:?}");
    }

    #[test]
    fn a_typed_line_that_fills_the_row_is_a_line_of_its_own() {
        // as the shells draw it: the line, then the cursor goes to the row below, where the program prints
        let mut c = TextCollector::default();
        c.set_size(10, 0);
        let mut out = c.feed("\x1b[HPS> \x1b[93mab\x1b[m\r\nPS> node\x1b[97m x\x1b[m");
        out.extend(c.feed("\x1b[3;1H\x1b[?25h"));
        out.extend(c.feed("SELF 42\r\n"));
        assert_eq!(out, ["PS> ab", "PS> node x", "SELF 42"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_typed_line_that_fills_the_last_row_of_the_screen_is_a_line_of_its_own() {
        // the screen scrolls: a line break comes after it, as after a row that wrapped
        let mut c = TextCollector::default();
        c.set_size(10, 0);
        c.set_typed("node abcdefghijk");
        assert_eq!(c.feed("PS> node a\r\nbcdefghijk\r\nSELF 42\r\n"), ["PS> node abcdefghijk", "SELF 42"]);
        // what the program prints is joined as before
        assert_eq!(c.feed("0123456789\r\nab\r\n"), ["0123456789ab"]);
    }

    #[test]
    fn a_backspace_after_a_full_row_takes_nothing_away() {
        let fed = |chunks: &[&str]| {
            let mut c = TextCollector::default();
            c.set_size(4, 0);
            chunks.iter().flat_map(|x| c.feed(x)).collect::<Vec<_>>()
        };
        if cfg!(windows) {
            assert_eq!(fed(&["abcd\x08", "\r\nef\r\n"]), ["abcdef"], "the wrap, as ConPTY sends it now and then");
        }
        assert_eq!(fed(&["abcd\x08 \x08xy\r\n"]), ["abcxy"], "the last character rubbed out, then two more");
        assert_eq!(fed(&["ab\x08 \x08\r\n"]), ["a"]);
    }

    #[test]
    fn painting_by_position_gives_each_row_once() {
        // conpty: position at a row, paint, position at the next row, paint
        assert_eq!(all(&["\x1b[1;1Hfirst\x1b[2;1Hsecond\x1b[3;1Hthird\r\n"]), ["first", "second", "third"]);
        // painting the same row again replaces it
        assert_eq!(all(&["\x1b[1;1Hold\x1b[1;1Hnew\r\n"]), ["new"]);
        // cursor forward is blanks
        assert_eq!(all(&["a\x1b[3Cb\r\n"]), ["a   b"]);
    }
}
