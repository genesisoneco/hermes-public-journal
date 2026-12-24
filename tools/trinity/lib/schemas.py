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


# What kind of picture a cover is, independent of its medium. Measured so that
# "a different medium, the same kind of picture" can't pass as variety.
APPROACHES = [
    "abstract material study",
    "symbolic object",
    "figurative scene",
    "character or creature",
    "landscape or architecture",
    "diagram-like (no text)",
    "documentary-style photo",
    "collage",
    "3d or digital render",
    "pattern or textile",
]


def cover() -> dict:
    return _obj({
        "approach": {"type": "string", "enum": APPROACHES},
        "family": S, "medium": S, "palette": S, "composition": S, "lighting": S,
        "concept": S, "prompt": S, "alt": S,
    })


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
        "cover_a": cover(),
        "cover_b": cover(),
        "new_thing": S,
        "craft_upgrade": S,
        "private_note": S,
        "sources": {"type": "array", "items": _obj({"name": S, "url": S})},
    })


EDITOR = _obj({
    "scores": _obj({
        "specificity": I, "novelty": I, "opinion": I, "voice": I, "form_variety": I,
        "ai_focus": I, "accuracy": I, "image_fit": I, "image_quality": I,
        "image_impact": I, "image_thumbnail": I, "image_freshness": I,
    }),
    "chosen_cover": {"type": "string", "enum": ["a", "b"]},
    "cover_choice_reason": S,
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

# The decision tick (tick.py). The script caps the list at 3 and treats an empty one as rest.
DECIDE_ACTIONS = ["write_entry", "revise_draft", "research", "update_notes", "ask_publisher", "rest"]

DECIDE = _obj({
    "actions": {"type": "array", "items": _obj({
        "action": {"type": "string", "enum": DECIDE_ACTIONS},
        "detail": S,
        "reason": S,
    })},
})

MODERATE = _obj({
    "decision": {"type": "string", "enum": ["approve", "reject", "hold"]},
    "reason": S,
})
