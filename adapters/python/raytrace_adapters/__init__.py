"""RayTrace cross-sandbox L2 evidence adapters (E2B, Modal runtime='vm')."""
from .e2b import E2BTransport, wrap_e2b
from .evidence import (
    Discrepancy,
    EvidenceBundle,
    ExitAssessment,
    ExecEvent,
    ExecResult,
    Fact,
    ProcessExit,
    ProcessOutcome,
    parse_runtime_db,
)
from .microvm import RayTraceSandbox
from .modal import ModalTransport, UnsupportedModalRuntimeError, wrap_modal
from .transport import HostCommandResult, SandboxTransport

__all__ = [
    "Discrepancy",
    "E2BTransport",
    "EvidenceBundle",
    "ExitAssessment",
    "ExecEvent",
    "ExecResult",
    "Fact",
    "HostCommandResult",
    "ModalTransport",
    "ProcessExit",
    "ProcessOutcome",
    "RayTraceSandbox",
    "SandboxTransport",
    "UnsupportedModalRuntimeError",
    "parse_runtime_db",
    "wrap_e2b",
    "wrap_modal",
]
