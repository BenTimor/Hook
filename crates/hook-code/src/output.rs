//! Output capture with a byte and line budget.
//!
//! The budget is enforced while the script runs, not after it, so a loop that
//! logs a million rows cannot exhaust memory before the cap is applied.

pub(crate) struct Output {
    text: String,
    bytes: usize,
    lines: usize,
    max_bytes: usize,
    max_lines: usize,
    truncated: bool,
}

impl Output {
    pub fn new(max_bytes: usize, max_lines: usize) -> Self {
        Self {
            text: String::new(),
            bytes: 0,
            lines: 0,
            max_bytes,
            max_lines,
            truncated: false,
        }
    }

    pub fn line(&mut self, line: &str) {
        for part in line.split('\n') {
            self.push_line(part);
            if self.truncated {
                return;
            }
        }
    }

    fn push_line(&mut self, line: &str) {
        if self.truncated {
            return;
        }
        if self.lines >= self.max_lines {
            self.truncated = true;
            return;
        }

        let available = self.max_bytes.saturating_sub(self.bytes);
        if available == 0 {
            self.truncated = true;
            return;
        }

        // A trailing newline is part of the budget. When only one byte is left,
        // spend it on the newline rather than on half a character.
        let room = available.saturating_sub(1);
        if line.len() <= room {
            self.text.push_str(line);
            self.text.push('\n');
            self.bytes += line.len() + 1;
            self.lines += 1;
            return;
        }

        // The line does not fit. Keep what does, on a character boundary.
        let mut taken = 0;
        for ch in line.chars() {
            let next = taken + ch.len_utf8();
            if next > room {
                break;
            }
            taken = next;
        }
        if taken > 0 {
            self.text.push_str(&line[..taken]);
            self.text.push('\n');
            self.bytes += taken + 1;
            self.lines += 1;
        }
        self.truncated = true;
    }

    pub fn snapshot(&self) -> (String, bool) {
        (self.text.clone(), self.truncated)
    }

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_whole_lines_until_the_byte_budget() {
        let mut out = Output::new(20, 10);
        out.line("12345678");
        out.line("12345678");
        out.line("12345678");
        let (text, truncated) = out.snapshot();
        assert!(truncated);
        assert!(text.len() <= 20, "{text:?}");
        assert_eq!(text, "12345678\n12345678\n1\n");
    }

    #[test]
    fn counts_a_multi_line_value_as_lines() {
        let mut out = Output::new(100, 2);
        out.line("a\nb\nc");
        let (text, truncated) = out.snapshot();
        assert_eq!(text, "a\nb\n");
        assert!(truncated);
    }

    #[test]
    fn cuts_on_a_character_boundary() {
        let mut out = Output::new(6, 10);
        out.line("ééé");
        let (text, truncated) = out.snapshot();
        assert!(truncated);
        assert!(text.chars().all(|c| c == 'é' || c == '\n'), "{text:?}");
        assert!(text.len() <= 6, "{text:?}");
    }
}
