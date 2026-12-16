//! TypeScript to JavaScript, with the types thrown away.
//!
//! QuickJS runs JavaScript. The model writes TypeScript because that is what
//! the API's declarations are written in and what every other tool surface
//! speaks. `oxc` parses the script, checks it, strips the types and prints it
//! back; nothing here decides what a function means.

use std::path::{Path, PathBuf};

use oxc::allocator::Allocator;
use oxc::codegen::{Codegen, CodegenOptions};
use oxc::diagnostics::OxcDiagnostic;
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::SourceType;
use oxc::transformer::{TransformOptions, Transformer};

use crate::types::{ScriptError, ScriptErrorKind};

/// Transforms one script.
///
/// `first_line_prefix` is the number of bytes the runtime put in front of the
/// user's first line (the async wrapper and the API bindings). Diagnostics on
/// line 1 are shifted back so the model reads the line and column of the code
/// it wrote, not of the wrapper.
pub fn strip_types(source: &str, first_line_prefix: usize) -> Result<Transform, ScriptError> {
    let allocator = Allocator::default();
    let source_type = SourceType::from_path("script.ts")
        .expect("a .ts path is always a TypeScript source type");

    let parsed = Parser::new(&allocator, source, source_type).parse();
    if let Some(error) = parsed.errors.first() {
        return Err(diagnostic(source, error, first_line_prefix));
    }

    let mut program = parsed.program;

    let semantic = SemanticBuilder::new()
        // The transformer triples scopes, symbols and references in the worst
        // case; reserving that up front avoids a reallocation and is what the
        // oxc example does.
        .with_excess_capacity(2.0)
        .build(&program);
    if let Some(error) = semantic.errors.first() {
        return Err(diagnostic(source, error, first_line_prefix));
    }
    let (symbols, scopes) = semantic.semantic.into_symbol_table_and_scope_tree();

    // The default transform is exactly what a sandbox wants: strip TypeScript,
    // keep the syntax QuickJS already understands. No helper runtime is
    // injected unless a downlevel transform needs one.
    let options = TransformOptions::default();
    let transformed = Transformer::new(&allocator, Path::new("script.ts"), &options)
        .build_with_symbols_and_scopes(symbols, scopes, &mut program);
    if let Some(error) = transformed.errors.first() {
        return Err(diagnostic(source, error, first_line_prefix));
    }

    let options = CodegenOptions {
        // A source map is how a QuickJS stack line finds the line the model
        // wrote: codegen reformats the script, so its line numbers are not the
        // user's.
        source_map_path: Some(PathBuf::from("script.js")),
        ..Default::default()
    };
    let printed = Codegen::new().with_options(options).build(&program);
    let lookup = printed
        .map
        .as_ref()
        .map(|map| {
            let mut table: Vec<(u32, u32, u32)> = map
                .get_tokens()
                .enumerate()
                .map(|(index, token)| {
                    (token.get_dst_line(), token.get_dst_col(), index as u32)
                })
                .collect();
            table.sort_unstable();
            table
        })
        .unwrap_or_default();

    Ok(Transform {
        code: printed.code,
        map: printed.map,
        lookup,
        first_line_prefix,
    })
}

/// The generated JavaScript and the means to map a generated position back to
/// the script the model wrote.
#[derive(Debug)]
pub struct Transform {
    pub code: String,
    map: Option<oxc::sourcemap::SourceMap>,
    lookup: Vec<(u32, u32, u32)>,
    first_line_prefix: usize,
}

impl Transform {
    /// Maps a 1-based QuickJS position to a 1-based position in the user's
    /// script. `None` when the map has no token there; the caller then reports
    /// the generated position rather than inventing one.
    pub fn original_position(&self, line: u32, column: u32) -> Option<(u32, u32)> {
        let map = self.map.as_ref()?;
        let token = map.lookup_token(
            &self.lookup,
            line.saturating_sub(1),
            column.saturating_sub(1),
        )?;
        let source_line = token.get_src_line() + 1;
        let source_column = token.get_src_col() + 1;
        let column = if source_line == 1 {
            source_column
                .saturating_sub(self.first_line_prefix as u32)
                .max(1)
        } else {
            source_column
        };
        Some((source_line, column))
    }
}

fn diagnostic(source: &str, error: &OxcDiagnostic, first_line_prefix: usize) -> ScriptError {
    let offset = error
        .labels
        .as_ref()
        .and_then(|labels| labels.first())
        .map(|label| label.offset())
        .unwrap_or(0);
    let (line, mut column) = line_col(source, offset);
    if line == 1 {
        column = column.saturating_sub(first_line_prefix as u32).max(1);
    }

    let mut message = error.message.to_string();
    if let Some(excerpt) = excerpt(source, line, column) {
        message.push('\n');
        message.push_str(&excerpt);
    }

    let mut shaped = ScriptError::new(ScriptErrorKind::Syntax, message).at(Some(line), Some(column));
    if let Some(help) = &error.help {
        shaped.message.push_str(&format!("\nhelp: {help}"));
    }
    shaped
}

fn line_col(source: &str, offset: usize) -> (u32, u32) {
    let mut line = 1u32;
    let mut column = 1u32;
    for (index, ch) in source.char_indices() {
        if index >= offset {
            break;
        }
        if ch == '\n' {
            line += 1;
            column = 1;
        } else {
            column += 1;
        }
    }
    (line, column)
}

/// A short code frame around the error, clipped so a one-line wrapper with a
/// few kilobytes of API bindings cannot flood the tool result.
fn excerpt(source: &str, line: u32, column: u32) -> Option<String> {
    let text = source.lines().nth((line as usize).saturating_sub(1))?;
    let column = column as usize;
    let start = column.saturating_sub(60);
    let end = (column + 60).min(text.len());
    let mut start = start.min(text.len());
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = end.max(start);
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    let mut visible = text[start..end].replace('\t', "    ");
    if start > 0 {
        visible.insert(0, '…');
    }
    if end < text.len() {
        visible.push('…');
    }
    let caret = column.saturating_sub(start + usize::from(start > 0)).max(1);
    Some(format!("  {visible}\n  {}^", " ".repeat(caret - 1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREFIX: &str = "(async()=>{";

    fn transform(code: &str) -> Result<Transform, ScriptError> {
        let source = format!("{PREFIX}{code}
}})()");
        strip_types(&source, PREFIX.len())
    }

    #[test]
    fn strips_annotations_and_interfaces() {
        let js = transform(
            "interface A { n: number }
const a: A = { n: 1 };
return a.n as number;",
        )
        .expect("valid TypeScript");
        let code = js.code;
        assert!(!code.contains("interface"), "{code}");
        assert!(!code.contains(": A"), "{code}");
        assert!(code.contains("return"), "{code}");
    }

    #[test]
    fn a_syntax_error_reports_the_users_line() {
        let err = transform("const a = 1;
const b: = 2;").unwrap_err();
        assert_eq!(err.kind, ScriptErrorKind::Syntax);
        assert_eq!(err.line, Some(2), "{err:?}");
        assert!(err.message.contains('b'), "{err:?}");
    }

    #[test]
    fn the_wrapper_prefix_is_not_the_users_column() {
        let source = format!("{PREFIX}const b: = 2;
}})()");
        let err = strip_types(&source, PREFIX.len()).unwrap_err();
        assert_eq!(err.line, Some(1), "{err:?}");
        assert!(
            err.column.unwrap_or(0) <= 10,
            "the column should be the user's, not the wrapper's: {err:?}"
        );
    }

    #[test]
    fn enums_and_generics_survive_as_runtime_code() {
        let js = transform(
            "enum Color { Red, Blue }
function first<T>(xs: T[]): T { return xs[0]; }
return first([Color.Blue]);",
        )
        .expect("valid TypeScript");
        let code = js.code;
        assert!(code.contains("Color"), "{code}");
        assert!(code.contains("first"), "{code}");
    }
}
