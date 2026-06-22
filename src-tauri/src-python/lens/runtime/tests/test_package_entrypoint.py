import importlib.util
import unittest


class PackageEntrypointTest(unittest.TestCase):
    def test_lens_package_has_module_entrypoint(self) -> None:
        self.assertIsNotNone(importlib.util.find_spec("lens.__main__"))


if __name__ == "__main__":
    unittest.main()
