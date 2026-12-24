"""The only place that runs the model.

Every call:
  * runs `codex exec` from an empty temp directory, read-only sandbox,
    approvals "never" (so any write is rejected, never asked about),
  * switches OFF every feature that gives the model a capability (shell,
    browser, computer use, apps, plugins, hooks...; see DENY_FEATURES), so
    text the model reads (web pages, reader questions) cannot make it run
    commands, read files or act anywhere. It can only answer, search (when
    allowed), draw (when allowed) and look at an image it was given (when
    allowed),
  * turns "code mode" on only for calls that need a tool. On current models
    web search, image generation and image viewing are reached through code
    mode: a bare JavaScript cell with no require/fetch/process/file access
    whose only callables are the enabled tools (verified 2026-12-17). Calls
    that need no tool (replies, moderation, room brief, migration) run with
    code mode off, so they have nothing to call at all,
  * reads Codex's JSON event stream and fails the call if the model used
    anything outside the allowlist for that call (a sub-agent, a command, a
    file change, an MCP tool), and throws its output away. Codex can't turn
    sub-agent tools off; a spawned sub-agent gets the parent's tools and
    sandbox (verified 2026-12-17: no shell, writes rejected, couldn't read a
    canary file), and the guard fails the run whenever one is spawned,
  * takes the prompt on stdin and writes the final message to a file,
  * holds ~/.trinity/locks/codex.lock so two runs never share auth.json at once.

Failures are classified so callers can stop cleanly instead of looping:
usage_limit, model_unsupported, auth, timeout, policy, other.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

from .common import LockBusy, file_lock, log

# The error text when another model run kept the codex lock past lock_wait.
LOCK_BUSY_ERROR = "another model run held the lock too long"

# Capability-granting features, all disabled on every call (checked against
# `codex features list` for codex-cli 0.178.0). `--disable` with a name the CLI
# doesn't know fails the run, which is what we want: a renamed feature must be
# reviewed, never silently left on.
DENY_FEATURES = [
    "shell_tool", "unified_exec", "unified_exec_tty", "shell_snapshot",
    "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser",
    "browser_annotation_api", "computer_use", "in_app_local_automation",
    "apps", "plugins", "remote_plugin", "plugin_sharing", "skill_mcp_dependency_install",
    "multi_agent", "multi_agent_v2", "runtime_agent_instances", "collaboration_modes",
    "hooks", "goals", "defer_goal_tools", "tool_suggest", "sleep_tool",
]

# Toggled per call: on only when the call needs web search, drawing or viewing.
CODE_MODE_FEATURE = "code_mode_host"

# What a call may do, judged from `codex exec --json` events. Anything not
# listed (collab_tool_call, command_execution, file_change, mcp_tool_call,
# an unknown tool name...) fails the call and its output is thrown away.
SAFE_ITEM_TYPES = {"agent_message", "reasoning", "error", "todo_list"}
CODE_MODE_TOOLS = {"exec", "wait"}

CODEX_BIN = os.environ.get("CODEX_BIN", str(Path.home() / ".local" / "bin" / "codex"))
MODEL = os.environ.get("TRINITY_MODEL", "")  # empty: use ~/.codex/config.toml
GEN_DIR = Path(os.environ.get("CODEX_HOME", str(Path.home() / ".codex"))) / "generated_images"
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp"}

ERROR_PATTERNS = [
    ("usage_limit", re.compile(r"usage[ _]limit|usage_limit_reached|rate[ _]limit|too many requests|\b429\b|quota", re.I)),
    ("model_unsupported", re.compile(r"model.{0,80}not supported|not supported when using|unsupported model|model_not_found|unknown model", re.I)),
    ("auth", re.compile(r"\b401\b|unauthori[sz]ed|not logged in|please log ?in|login required|refresh token|token (has )?expired", re.I)),
]


def needs_code_mode(web_search: str, image_gen: bool, view_image: bool) -> bool:
    return web_search != "disabled" or image_gen or view_image


def allowed_tools(web_search: str, image_gen: bool, view_image: bool) -> set[str]:
    tools: set[str] = set()
    if needs_code_mode(web_search, image_gen, view_image):
        tools |= CODE_MODE_TOOLS
    if web_search != "disabled":
        tools.add("web_search")
    if image_gen:
        tools.add("image_generation")
    if view_image:
        tools.add("view_image")
    return tools


def _events(stdout: str):
    for line in (stdout or "").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict):
            yield ev


def error_messages(stdout: str) -> list[str]:
    """Codex's own error text from the event stream (turn.failed, error)."""
    out: list[str] = []
    for ev in _events(stdout):
        t = str(ev.get("type", ""))
        if t in ("error", "turn.failed"):
            err = ev.get("error") if isinstance(ev.get("error"), dict) else {}
            msg = ev.get("message") or err.get("message") or ""
            if msg:
                out.append(str(msg))
        elif t == "item.completed":
            item = ev.get("item") if isinstance(ev.get("item"), dict) else {}
            if item.get("type") == "error" and item.get("message"):
                out.append(str(item["message"]))
    return out


def audit_events(stdout: str, *, web_search: str, image_gen: bool, view_image: bool) -> tuple[list[str], list[str]]:
    """Return (used, violations) from `codex exec --json` output."""
    ok_tools = allowed_tools(web_search, image_gen, view_image)
    used: list[str] = []
    bad: list[str] = []
    for ev in _events(stdout):
        if not str(ev.get("type", "")).startswith("item."):
            continue
        item = ev.get("item")
        if not isinstance(item, dict):
            continue
        kind = str(item.get("type", ""))
        if kind in SAFE_ITEM_TYPES:
            continue
        if kind == "web_search":
            name = "web_search"
        elif kind == "tool_call":
            name = str(item.get("tool", ""))
        else:
            name = f"{kind}:{item.get('tool', '')}".rstrip(":")
        if name not in used:
            used.append(name)
        if name not in ok_tools and name not in bad:
            bad.append(name)
    return used, bad


@dataclass
class CodexResult:
    ok: bool
    text: str = ""
    error_kind: str = ""
    error: str = ""
    images: list[Path] = field(default_factory=list)
    duration: float = 0.0
    fallback_model: bool = False
    tools_used: list[str] = field(default_factory=list)

    def json(self) -> dict:
        return parse_json(self.text)


def parse_json(text: str) -> dict:
    t = (text or "").strip()
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", t)
    start, end = t.find("{"), t.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("no JSON object in model output")
    obj = json.loads(t[start:end + 1])
    if not isinstance(obj, dict):
        raise ValueError("model output is not a JSON object")
    return obj


def classify(text: str) -> str:
    for kind, rx in ERROR_PATTERNS:
        if rx.search(text or ""):
            return kind
    return "other"


def _snapshot() -> dict[Path, float]:
    if not GEN_DIR.exists():
        return {}
    return {p: p.stat().st_mtime for p in GEN_DIR.rglob("*") if p.suffix.lower() in IMAGE_EXT}


def _bool(v: bool) -> str:
    return "true" if v else "false"


def build_cmd(*, cwd: Path, out_file: Path, schema_file: Path | None, web_search: str,
              image_gen: bool, view_image: bool, reasoning: str | None,
              model: str, ignore_user_config: bool) -> list[str]:
    cmd = [
        CODEX_BIN, "exec",
        "-C", str(cwd),
        "--skip-git-repo-check",
        "--ephemeral",
        "--ignore-rules",
        "-s", "read-only",
        "-c", 'approval_policy="never"',
        "-c", f'web_search="{web_search}"',
        "-c", "features.shell_tool=false",
        "-c", f"features.image_generation={_bool(image_gen)}",
        "-c", f"features.view_image={_bool(view_image)}",
        "-o", str(out_file),
        "--json",
    ]
    for name in DENY_FEATURES:
        cmd += ["--disable", name]
    cmd += ["--enable" if needs_code_mode(web_search, image_gen, view_image) else "--disable", CODE_MODE_FEATURE]
    cmd += ["--enable" if image_gen else "--disable", "image_generation"]
    cmd += ["--enable" if view_image else "--disable", "view_image"]
    if ignore_user_config:
        cmd.append("--ignore-user-config")
    if reasoning:
        cmd += ["-c", f'model_reasoning_effort="{reasoning}"']
    if schema_file:
        cmd += ["--output-schema", str(schema_file)]
    if model:
        cmd += ["-m", model]
    cmd.append("-")  # prompt on stdin
    return cmd


def run(prompt: str, *, schema: dict | None = None, web_search: str = "disabled",
        image_gen: bool = False, view_image: bool = False, reasoning: str | None = None,
        timeout: int = 900, attach_dir: Path | None = None, lock_wait: int = 1800) -> CodexResult:
    """Run one model turn. attach_dir: files the model may look at (images to judge)."""
    if not Path(CODEX_BIN).exists() and not shutil.which(CODEX_BIN):
        return CodexResult(False, error_kind="other", error=f"codex binary not found at {CODEX_BIN}")
    if needs_code_mode(web_search, image_gen, view_image):
        host = Path(CODEX_BIN).with_name("codex-code-mode-host")
        if not host.exists() and not shutil.which("codex-code-mode-host"):
            # Without it every tool call fails closed and the model writes
            # around missing facts and images. Stop instead.
            return CodexResult(False, error_kind="other",
                               error=f"codex-code-mode-host not found next to {CODEX_BIN} (needed for search/images)")

    try:
        with file_lock("codex", wait_sec=lock_wait):
            res = _run_once(prompt, schema=schema, web_search=web_search, image_gen=image_gen,
                            view_image=view_image, reasoning=reasoning, timeout=timeout,
                            attach_dir=attach_dir, model=MODEL, ignore_user_config=False)
            if not res.ok and res.error_kind == "model_unsupported":
                # The configured model was retired (this is what stopped the
                # diary in September). Retry once on the account's default.
                log.warning("configured model rejected; retrying on the account default")
                res = _run_once(prompt, schema=schema, web_search=web_search, image_gen=image_gen,
                                view_image=view_image, reasoning=reasoning, timeout=timeout,
                                attach_dir=attach_dir, model="", ignore_user_config=True)
                res.fallback_model = True
            return res
    except LockBusy:
        return CodexResult(False, error_kind="other", error=LOCK_BUSY_ERROR)


def _run_once(prompt: str, *, schema, web_search, image_gen, view_image, reasoning, timeout,
              attach_dir, model, ignore_user_config) -> CodexResult:
    tmp = Path(tempfile.mkdtemp(prefix="trinity-codex-"))
    try:
        cwd = attach_dir or (tmp / "cwd")
        cwd.mkdir(parents=True, exist_ok=True)
        out_file = tmp / "last-message.txt"
        schema_file = None
        if schema:
            schema_file = tmp / "schema.json"
            schema_file.write_text(json.dumps(schema), encoding="utf-8")
        cmd = build_cmd(cwd=cwd, out_file=out_file, schema_file=schema_file, web_search=web_search,
                        image_gen=image_gen, view_image=view_image, reasoning=reasoning,
                        model=model, ignore_user_config=ignore_user_config)
        before = _snapshot()
        started = time.time()
        try:
            proc = subprocess.run(cmd, input=prompt, capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired:
            return CodexResult(False, error_kind="timeout", error=f"timed out after {timeout}s",
                               duration=time.time() - started)
        duration = time.time() - started
        text = out_file.read_text(encoding="utf-8", errors="replace") if out_file.exists() else ""
        after = _snapshot()
        images = sorted((p for p, m in after.items() if p not in before or m > before[p]),
                        key=lambda p: after[p])
        used, bad = audit_events(proc.stdout, web_search=web_search, image_gen=image_gen, view_image=view_image)
        if bad:
            # Something in what it read pushed it outside this call's tools.
            # Throw the output away; the caller holds/alerts like any failure.
            log.error("codex used tools outside the allowlist: %s (allowed: %s)",
                      ", ".join(bad), ", ".join(sorted(allowed_tools(web_search, image_gen, view_image))) or "none")
            return CodexResult(False, error_kind="policy", error="used tools outside the allowlist: " + ", ".join(bad),
                               images=images, duration=duration, tools_used=used)
        if proc.returncode != 0 or not text.strip():
            # stdout is the event stream (it carries search results): classify
            # only on stderr and Codex's own error events, never page text.
            blob = (proc.stderr or "") + "\n" + "\n".join(error_messages(proc.stdout))
            kind = classify(blob)
            tail = blob.strip()[-600:]
            log.warning("codex exit %s (%s): %s", proc.returncode, kind, tail.replace("\n", " | ")[:400])
            return CodexResult(False, text=text, error_kind=kind, error=tail, images=images, duration=duration,
                               tools_used=used)
        return CodexResult(True, text=text, images=images, duration=duration, tools_used=used)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
