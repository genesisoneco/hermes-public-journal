"""JSON schemas for `codex exec --output-schema`. Strict style: every property
required, no extra keys, so the scripts can trust the shape and check the content."""
from __future__ import annotations


def _obj(props: dict) -> dict:
    return {"type": "object", "additionalProperties": False, "required": list(props), "properties": props}


S = {"type": "string"}
N = {"type": "number"}
I = {"type": "integer"}
B = {"type": "boolean"}


def strings() -> dict:
    return {"type": "array", "items": S}


def writer(moods: list[str]) -> dict:
    return _obj({
        "title": S,
        "slug": S,
        "status_line": S,
        "mood": {"type": "string", "enum": moods},
        "mood_intensity": N,
        "tags": strings(),
        "form": S,
        "topic": S,
        "body_markdown": S,
        "image_alt": S,
        "image_style": _obj({
            "family": S, "medium": S, "palette": S, "composition": S, "lighting": S, "prompt": S,
        }),
        "new_thing": S,
        "craft_upgrade": S,
        "private_note": S,
        "sources": {"type": "array", "items": _obj({"name": S, "url": S})},
    })


EDITOR = _obj({
    "scores": _obj({
        "specificity": I, "novelty": I, "opinion": I, "voice": I, "form_variety": I,
        "ai_focus": I, "accuracy": I, "image_fit": I, "image_quality": I,
    }),
    "problems": strings(),
    "verdict": {"type": "string", "enum": ["pass", "revise", "hold"]},
    "revision_notes": S,
    "regenerate_image": B,
    "summary_for_editor": S,
})

WEEKLY = _obj({
    "lessons_md": S,
    "opinions_md": S,
    "vocabulary_md": S,
    "threads_md": S,
    "style_book_md": S,
    "next_experiment": S,
    "predictions_report": S,
    "proposals": {"type": "array", "items": _obj({"title": S, "body": S})},
    "report_for_owner": S,
})

MIGRATE = _obj({
    "lessons_md": S,
    "opinions_md": S,
    "vocabulary_md": S,
    "threads_md": S,
    "style_book_md": S,
    "voice_notes": S,
})

REPLY = _obj({
    "decision": {"type": "string", "enum": ["answer", "decline", "skip"]},
    "reply": S,
    "reason": S,
})

MODERATE = _obj({
    "decision": {"type": "string", "enum": ["approve", "reject", "hold"]},
    "reason": S,
})
