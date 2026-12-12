"""RayTrace cross-sandbox L2 evidence adapters (E2B, Floo, Modal runtime='vm')."""
from .e2b import E2BTransport, wrap_e2b
from .evidence import (
    Discrepancy,
    EvidenceBundle,
    ExecEvent,
    ExecResult,
    Fact,
    ProcessExit,
    parse_runtime_db,
)
from .floo import FlooTransport, UnsupportedFlooRuntimeError, wrap_floo
from .microvm import RayTraceSandbox
from .modal import ModalTransport, UnsupportedModalRuntimeError, wrap_modal
from .transport import HostCommandResult, SandboxTransport

__all__ = [
    "Discrepancy",
    "E2BTransport",
    "EvidenceBundle",
    "ExecEvent",
    "ExecResult",
    "Fact",
    "FlooTransport",
    "HostCommandResult",
    "ModalTransport",
    "ProcessExit",
    "RayTraceSandbox",
    "SandboxTransport",
    "UnsupportedFlooRuntimeError",
    "UnsupportedModalRuntimeError",
    "parse_runtime_db",
    "wrap_e2b",
    "wrap_floo",
    "wrap_modal",
]
