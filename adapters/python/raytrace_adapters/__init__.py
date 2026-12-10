"""RayTrace cross-sandbox evidence adapters.

L2 guest-kernel for E2B and Modal `runtime="vm"`; L1 perimeter for Modal's
default `runtime="gvisor"` sandboxes.
"""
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
from .microvm import RayTraceSandbox
from .modal import ModalTransport, UnsupportedModalRuntimeError, wrap_modal
from .modal_sidecar import (
    GvisorPerimeterRecorder,
    ModalSidecarTransport,
    UnreachableSidecarError,
    UnsupportedModalGvisorError,
    wrap_modal_gvisor,
)
from .transport import HostCommandResult, SandboxTransport

__all__ = [
    "Discrepancy",
    "E2BTransport",
    "EvidenceBundle",
    "ExecEvent",
    "ExecResult",
    "Fact",
    "GvisorPerimeterRecorder",
    "HostCommandResult",
    "ModalSidecarTransport",
    "ModalTransport",
    "ProcessExit",
    "RayTraceSandbox",
    "SandboxTransport",
    "UnreachableSidecarError",
    "UnsupportedModalGvisorError",
    "UnsupportedModalRuntimeError",
    "parse_runtime_db",
    "wrap_e2b",
    "wrap_modal",
    "wrap_modal_gvisor",
]
