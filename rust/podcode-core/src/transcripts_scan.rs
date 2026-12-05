//! An allocation-free check of one transcript line (ACH-263): whether `JSON.parse` would take it as
//! an object, and the raw text of its top-level `id`. serde_json allocates on this path (a boxed error
//! for every line that does not parse, a scratch stack for values nested two deep), and a cold read
//! runs it on every line of the file, almost all of which it then discards.
//!
//! The grammar is JSON's (RFC 8259), as JSON.parse accepts it: whitespace is space, tab, CR and LF;
//! strings hold no raw control characters, and any `\u` escape, lone surrogates included; numbers are
//! `-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`. Nesting stops at 128 levels, as serde_json's does, so a
//! line this accepts is one serde_json also parses. A line that is not an object is refused:
//! store.ts never writes one.

/// The deepest nesting accepted (serde_json's recursion limit).
const MAX_DEPTH: usize = 128;

/// The raw text of the line's top-level `id` (the last one, as JSON.parse keeps), None when it has
/// none, or Err when the line is not a JSON object.
pub fn object_id(line: &[u8]) -> Result<Option<&[u8]>, ()> {
    let mut s = Scanner { b: line, i: 0 };
    s.ws();
    if s.peek() != Some(b'{') {
        return Err(());
    }
    s.i += 1;
    let mut id = None;
    s.ws();
    if s.peek() == Some(b'}') {
        s.i += 1;
    } else {
        loop {
            s.ws();
            let key = s.string()?;
            s.ws();
            s.expect(b':')?;
            s.ws();
            let start = s.i;
            s.value(1)?;
            if key == b"id" {
                id = Some(&line[start..s.i]);
            }
            s.ws();
            match s.next() {
                Some(b',') => continue,
                Some(b'}') => break,
                _ => return Err(()),
            }
        }
    }
    s.ws();
    if s.i == line.len() {
        Ok(id)
    } else {
        Err(())
    }
}

struct Scanner<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> Scanner<'a> {
    fn peek(&self) -> Option<u8> {
        self.b.get(self.i).copied()
    }

    fn next(&mut self) -> Option<u8> {
        let c = self.peek()?;
        self.i += 1;
        Some(c)
    }

    fn expect(&mut self, c: u8) -> Result<(), ()> {
        if self.next() == Some(c) {
            Ok(())
        } else {
            Err(())
        }
    }

    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn value(&mut self, depth: usize) -> Result<(), ()> {
        match self.peek().ok_or(())? {
            b'{' => {
                if depth >= MAX_DEPTH {
                    return Err(());
                }
                self.i += 1;
                self.ws();
                if self.peek() == Some(b'}') {
                    self.i += 1;
                    return Ok(());
                }
                loop {
                    self.ws();
                    self.string()?;
                    self.ws();
                    self.expect(b':')?;
                    self.ws();
                    self.value(depth + 1)?;
                    self.ws();
                    match self.next() {
                        Some(b',') => continue,
                        Some(b'}') => return Ok(()),
                        _ => return Err(()),
                    }
                }
            }
            b'[' => {
                if depth >= MAX_DEPTH {
                    return Err(());
                }
                self.i += 1;
                self.ws();
                if self.peek() == Some(b']') {
                    self.i += 1;
                    return Ok(());
                }
                loop {
                    self.ws();
                    self.value(depth + 1)?;
                    self.ws();
                    match self.next() {
                        Some(b',') => continue,
                        Some(b']') => return Ok(()),
                        _ => return Err(()),
                    }
                }
            }
            b'"' => self.string().map(|_| ()),
            b't' => self.literal(b"true"),
            b'f' => self.literal(b"false"),
            b'n' => self.literal(b"null"),
            _ => self.number(),
        }
    }

    fn literal(&mut self, word: &[u8]) -> Result<(), ()> {
        if self.b[self.i..].starts_with(word) {
            self.i += word.len();
            Ok(())
        } else {
            Err(())
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.i;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.i += 1;
        }
        self.i - start
    }

    fn number(&mut self) -> Result<(), ()> {
        if self.peek() == Some(b'-') {
            self.i += 1;
        }
        match self.peek() {
            Some(b'0') => self.i += 1,
            Some(b'1'..=b'9') => {
                self.digits();
            }
            _ => return Err(()),
        }
        if self.peek() == Some(b'.') {
            self.i += 1;
            if self.digits() == 0 {
                return Err(());
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if self.digits() == 0 {
                return Err(());
            }
        }
        Ok(())
    }

    /// A string; returns its content as written (escapes not decoded).
    fn string(&mut self) -> Result<&'a [u8], ()> {
        self.expect(b'"')?;
        let start = self.i;
        loop {
            match self.next().ok_or(())? {
                b'"' => break,
                b'\\' => match self.next().ok_or(())? {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    b'u' => {
                        for _ in 0..4 {
                            if !self.next().ok_or(())?.is_ascii_hexdigit() {
                                return Err(());
                            }
                        }
                    }
                    _ => return Err(()),
                },
                0x00..=0x1f => return Err(()),
                _ => {}
            }
        }
        let content = &self.b[start..self.i - 1];
        // Text beyond ASCII must be valid UTF-8, as serde_json requires (store.ts only writes UTF-8).
        if !content.is_ascii() && std::str::from_utf8(content).is_err() {
            return Err(());
        }
        Ok(content)
    }
}

#[cfg(test)]
mod tests {
    use super::object_id;

    #[test]
    fn ids_and_refusals() {
        assert_eq!(object_id(br#"{"id":"a","x":1}"#), Ok(Some(&br#""a""#[..])));
        assert_eq!(object_id(br#" { "x" : [1, {"id": "inner"}], "id" : 5 } "#), Ok(Some(&b"5"[..])));
        assert_eq!(object_id(br#"{"id":"a","id":"b"}"#), Ok(Some(&br#""b""#[..])), "the last id, as JSON.parse keeps");
        assert_eq!(object_id(br#"{"id":null}"#), Ok(Some(&b"null"[..])));
        assert_eq!(object_id(br#"{"x":"\ud800 lone"}"#), Ok(None));
        assert_eq!(object_id(b"{}"), Ok(None));
        for bad in [&b""[..], b"not json", b"{\"id\":\"cut", b"{\"a\":1,}", b"{\"a\":01}", b"{\"a\":1.}", b"{\"a\":.5}", b"{\"a\":\"\x01\"}", b"{\"a\":\"\\x\"}", b"[1]", b"5", b"{\"a\":1} x", b"{\"a\":tru}", b"{\"a\":\"\xff\"}"] {
            assert_eq!(object_id(bad), Err(()), "{}", String::from_utf8_lossy(bad));
        }
        let deep = format!("{{\"a\":{}1{}}}", "[".repeat(127), "]".repeat(127));
        assert!(object_id(deep.as_bytes()).is_ok());
        let deeper = format!("{{\"a\":{}1{}}}", "[".repeat(128), "]".repeat(128));
        assert_eq!(object_id(deeper.as_bytes()), Err(()));
    }

    #[test]
    fn agrees_with_serde_json_on_what_parses() {
        // Every line the scanner accepts, serde_json parses into the map the kept lines use, and the reverse.
        let lines: [&[u8]; 9] = [
            br#"{"id":"a","n":[1,2.5,1e21,-0,1E-7],"o":{"p":[true,false,null]}}"#,
            br#"{"id":"\ud83d\ude00","t":"\" \\ \/ \b \f \n \r \t \u00e9"}"#,
            b"{\"id\":\"caf\xc3\xa9\"}",
            br#"{"a":-01}"#,
            br#"{"a":1e}"#,
            br#"{"a":"\u12"}"#,
            br#"{"id":"x"} "#,
            b"\t{\"id\":\"x\"}\r",
            br#"{"a":[1,]}"#,
        ];
        for line in lines {
            let serde = serde_json::from_slice::<indexmap::IndexMap<String, &serde_json::value::RawValue>>(line).is_ok();
            assert_eq!(object_id(line).is_ok(), serde, "{}", String::from_utf8_lossy(line));
        }
    }
}
