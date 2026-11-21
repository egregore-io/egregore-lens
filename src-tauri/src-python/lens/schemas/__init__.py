"""Per-domain pydantic wire schemas for the Lens Python bridge.

Every name is re-exported flat so importers keep using
``from lens.schemas import X`` regardless of which domain module owns ``X``.
``common`` is imported first (it is dependency-free); domain modules import
from ``common`` (and occasionally from each other), never the reverse.
"""

from lens.schemas.common import *       # noqa: F401,F403
from lens.schemas.comments import *     # noqa: F401,F403
from lens.schemas.agents import *       # noqa: F401,F403
from lens.schemas.context import *      # noqa: F401,F403
from lens.schemas.display_shape import *  # noqa: F401,F403
from lens.schemas.logs import *         # noqa: F401,F403
from lens.schemas.profiles import *     # noqa: F401,F403
from lens.schemas.projects import *     # noqa: F401,F403
from lens.schemas.scaffolds import *    # noqa: F401,F403
from lens.schemas.sessions import *     # noqa: F401,F403
from lens.schemas.themes import *       # noqa: F401,F403
from lens.schemas.usage import *        # noqa: F401,F403
from lens.schemas.workspace import *    # noqa: F401,F403
