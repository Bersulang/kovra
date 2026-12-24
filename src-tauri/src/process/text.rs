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
    /// Row the cursor was last put on with an absolute position (conpty paints by position).
    row: u32,
    /// Width of the terminal in cells (0: not known). A line that fills it and is then broken is one line that wrapped:
    /// ConPTY ends every wrapped row with a line break of its own. (A printed line whose length is a multiple of the width counts as
    /// wrapped: the bytes are the same.)
    cols: usize,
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
    pub fn set_width(&mut self, cols: usize) {
        self.cols = cols;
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

    fn save_pending(&mut self, tail: &str) {
        if tail.len() <= MAX_PENDING {
            self.pending = tail.to_string();
        }
    }

    /// Lines that were completed by `chunk`.
    pub fn feed(&mut self, chunk: &str) -> Vec<String> {
        let mut out = vec![];
        let mut input = std::mem::take(&mut self.pending);
        input.push_str(chunk);
        let mut it = input.char_indices().peekable();
        while let Some((i, c)) = it.next() {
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
                                    self.csi(&body[..k], fin, &mut out);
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
                    // the row is full: the break after it is ConPTY's wrap on Windows, the line goes on
                    if !(cfg!(windows) && self.row_full() && !self.typed_ends_here()) {
                        self.finish(&mut out);
                    }
                    self.on_last = false;
                    self.cr = false;
                    self.row += 1;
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
        out
    }

    fn typed_ends_here(&self) -> bool {
        !self.typed.is_empty() && self.line.ends_with(&self.typed)
    }

    fn finish(&mut self, out: &mut Vec<String>) {
        out.push(self.line.trim_end().to_string());
        self.line.clear();
    }

    fn csi(&mut self, params: &str, fin: char, out: &mut Vec<String>) {
        if fin != 'm' {
            self.on_last = false;
        }
        let num = |s: &str, d: u32| s.split(';').next().and_then(|p| p.parse().ok()).unwrap_or(d);
        match fin {
            // position the cursor: another row below ends the line, the same row starts it over
            'H' | 'f' => {
                let mut p = params.split(';');
                let row = p.next().and_then(|r| r.parse::<u32>().ok()).unwrap_or(1);
                let col = p.next().and_then(|c| c.parse::<u32>().ok()).unwrap_or(1);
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
        c.set_width(10);
        let mut out = vec![];
        for chunk in ["abcdefghij\r\nklmno\r\n", "0123456789\r\n0123456789\r\nend\r\n", "中文中文中\r\nx\r\n"] {
            out.extend(c.feed(chunk));
        }
        assert_eq!(out, ["abcdefghijklmno", "01234567890123456789end", "中文中文中x"]);
        // without a width every row is a line
        assert_eq!(all(&["abcdefghij\r\nklmno\r\n"]), ["abcdefghij", "klmno"]);
    }

    #[test]
    fn a_typed_line_that_fills_the_row_is_a_line_of_its_own() {
        // as the shells draw it: the line, then the cursor goes to the row below, where the program prints
        let mut c = TextCollector::default();
        c.set_width(10);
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
        c.set_width(10);
        c.set_typed("node abcdefghijk");
        assert_eq!(c.feed("PS> node a\r\nbcdefghijk\r\nSELF 42\r\n"), ["PS> node abcdefghijk", "SELF 42"]);
        // what the program prints is joined as before
        assert_eq!(c.feed("0123456789\r\nab\r\n"), ["0123456789ab"]);
    }

    #[test]
    fn a_backspace_after_a_full_row_takes_nothing_away() {
        let fed = |chunks: &[&str]| {
            let mut c = TextCollector::default();
            c.set_width(4);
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
