"""``fake_module`` installs a stand-in Agent module, with any missing parent packages, for one test only."""

import sys

import pytest

from conftest import fake_module


def test_a_fake_module_and_its_registered_parents_are_gone_after_the_test() -> None:
    with pytest.MonkeyPatch.context() as patch:
        module = fake_module(patch, "synthetic_agent.tools.leaf", answer=42)
        import synthetic_agent.tools.leaf
        from synthetic_agent.tools.leaf import answer

        assert (synthetic_agent.tools.leaf, answer) == (module, 42)
    assert [name for name in sys.modules if name.split(".")[0] == "synthetic_agent"] == []
