import os

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
os.environ.setdefault("PYDANTIC_AI_NO_VERSION_CHECK", "1")

from pathlib import Path  # noqa: E402

import pytest  # noqa: E402

from finrod.config import Config, ModelCapability  # noqa: E402
from finrod.core import Core  # noqa: E402
from finrod.prompts import canary_of  # noqa: E402
from tests.fake_model import FakeModel  # noqa: E402
from tests.fakes import FakeExa, FakeImladris, FakeVoice  # noqa: E402


def make_config(tmp_path: Path, **kw) -> Config:
    kw.setdefault("model", "deepseek-v4.1-flash")
    # The provider state the fake model runs with: images, no PDFs.
    kw.setdefault("model_capability", ModelCapability(images=True, pdf=False, context_window=1_000_000))
    return Config(data_dir=tmp_path, **kw)


def make_core(tmp_path: Path, *, fake: FakeModel | None = None, profile: str = "default",
              config: Config | None = None, with_memory: bool = False, with_library: bool = False,
              with_exa: bool = False, voice=None) -> Core:
    config = config or make_config(tmp_path)
    fake = fake or FakeModel()
    shared: list = []
    memory = FakeImladris("memory", shared) if with_memory else None
    library = FakeImladris("library", shared) if with_library else None
    exa = FakeExa() if with_exa else None
    if voice is None and with_exa:
        voice = FakeVoice()
    core = Core(config, profile, model=fake.model, model_settings=None,
                memory=memory, library=library, exa=exa, voice=voice)
    core.fake = fake  # type: ignore[attr-defined]
    core.fake_memory = memory  # type: ignore[attr-defined]
    core.fake_library = library  # type: ignore[attr-defined]
    core.fake_exa = exa  # type: ignore[attr-defined]
    core.fake_store_items = shared  # type: ignore[attr-defined]
    return core


@pytest.fixture
def core(tmp_path):
    c = make_core(tmp_path)
    yield c
