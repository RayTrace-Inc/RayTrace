"""RayTrace cross-sandbox L2 evidence adapters (E2B, Modal runtime='vm')."""
from .e2b import E2BTransport, wrap_e2b
from .evidence import (
    Discrepancy,
    UnknownClaim,
    EvidenceBundle,
    ExecEvent,
    ExitAssessment,
    ExecResult,
    Fact,
    ProcessExit,
    parse_runtime_db,
)
from .microvm import IncompleteEvidenceError, RayTraceSandbox
from .modal import ModalTransport, UnsupportedModalRuntimeError, wrap_modal
from .transport import HostCommandResult, SandboxTransport

__all__ = [
    "Discrepancy",
    "UnknownClaim",
    "E2BTransport",
    "EvidenceBundle",
    "ExecEvent",
    "ExitAssessment",
    "ExecResult",
    "Fact",
    "HostCommandResult",
    "IncompleteEvidenceError",
    "ModalTransport",
    "ProcessExit",
    "RayTraceSandbox",
    "SandboxTransport",
    "UnsupportedModalRuntimeError",
    "parse_runtime_db",
    "wrap_e2b",
    "wrap_modal",
]
