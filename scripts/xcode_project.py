"""What each target of the Xcode project builds, whether the project lists its files or syncs their folder (TAL-2244).

app_test_plan.py, changed-components.py and app/ci/release_notes.py read the project through this module.
"""

from dataclasses import dataclass, field
import os
import re

TOKEN = re.compile(r'\s+|//[^\n]*|/\*.*?\*/|("(?:[^"\\]|\\.)*"|[{}()=;,]|[^\s{}()=;,"]+)', re.S)
# Folders Xcode builds as one item.
PACKAGES = (".xcassets", ".icon", ".bundle", ".xcdatamodeld", ".lproj")
LISTED = ("PBXSourcesBuildPhase", "PBXResourcesBuildPhase", "PBXFrameworksBuildPhase", "PBXCopyFilesBuildPhase")


def parse(text):
    """The property list as dicts, lists and strings; ValueError when it is not one."""
    tokens, index = [], 0
    while index < len(text):
        match = TOKEN.match(text, index)
        if not match:
            raise ValueError("unreadable project file")
        if match[1]:
            tokens.append(match[1])
        index = match.end()
    tokens.reverse()

    def take(expected=None):
        token = tokens.pop() if tokens else None
        if token is None or expected and token != expected:
            raise ValueError("unreadable project file")
        return token

    def scalar(token):
        if token in "{}()=;,":
            raise ValueError("unreadable project file")
        return re.sub(r"\\(.)", lambda match: {"n": "\n", "t": "\t"}.get(match[1], match[1]), token[1:-1], flags=re.S) \
            if token[0] == '"' else token

    def value():
        token = take()
        if token == "{":
            result = {}
            while tokens and tokens[-1] != "}":
                key = scalar(take())
                take("=")
                result[key] = value()
                take(";")
            take("}")
            return result
        if token == "(":
            result = []
            while tokens and tokens[-1] != ")":
                result.append(value())
                if tokens and tokens[-1] == ",":
                    take()
            take(")")
            return result
        return scalar(token)

    result = value()
    if tokens or not isinstance(result, dict):
        raise ValueError("unreadable project file")
    return result


@dataclass
class Target:
    kind: str
    settings: dict  # Configuration name -> [its xcconfig, its build settings].
    files: set = field(default_factory=set)  # Listed files and package products.
    folders: dict = field(default_factory=dict)  # Synced folder -> [its files outside the target, its folder references].
    other: list = field(default_factory=list)  # Embedded products, dependencies, build rules, scripts, per-file settings.

    @property
    def tests(self):
        return self.kind.endswith((".unit-test", ".ui-testing"))

    def members(self, paths):
        """What the target builds, given every path in the tree. A package such as an asset catalog is one member."""
        found = set(self.files)
        for folder, (outside, references) in self.folders.items():
            for path in paths:
                if not path.startswith(folder + "/"):
                    continue
                parts = path[len(folder) + 1:].split("/")
                item = next((prefix for end in range(1, len(parts)) for prefix in ["/".join(parts[:end])]
                             if prefix in references or prefix.endswith(PACKAGES)), "/".join(parts))
                if item not in outside:
                    found.add(f"{folder}/{item}")
        return found


def load(text, directory="app"):
    """The project's own build inputs and its targets by name, with paths under `directory`, which holds the project.
    ValueError when the project cannot be read."""
    try:
        return _load(text, directory)
    except (KeyError, AttributeError, TypeError) as error:
        raise ValueError(f"unreadable project file: {error!r}") from error


def _load(text, directory):
    objects = parse(text).get("objects")
    if not isinstance(objects, dict):
        raise ValueError("the project file lists no objects")
    parents = {child: key for key, body in objects.items() if body.get("isa") in ("PBXGroup", "PBXVariantGroup")
               for child in body.get("children", [])}

    def located(key):
        if key not in objects:
            raise ValueError(f"the project file has no object {key}")
        parts = []
        while key in objects:
            body = objects[key]
            parts.append(body.get("path", ""))
            tree = body.get("sourceTree", "<group>")
            if tree == "BUILT_PRODUCTS_DIR":
                return f"product:{parts[-1]}"
            if tree == "SOURCE_ROOT":
                break
            if tree != "<group>":
                raise ValueError(f"unsupported source tree {tree}")
            key = parents.get(key)
        return os.path.normpath(os.path.join(directory, *filter(None, reversed(parts))))

    def configurations(key):
        bodies = [objects[each] for each in objects.get(key, {}).get("buildConfigurations", [])]
        return {body["name"]: [located(body["baseConfigurationReference"]) if "baseConfigurationReference" in body else None,
                               body.get("buildSettings", {})] for body in bodies}

    targets = {}
    for key, body in objects.items():
        if body.get("isa") not in ("PBXNativeTarget", "PBXAggregateTarget", "PBXLegacyTarget"):
            continue
        target = Target(body.get("productType", ""), configurations(body.get("buildConfigurationList")))
        for phase in (objects[each] for each in body.get("buildPhases", [])):
            if phase["isa"] not in LISTED:
                target.other.append(phase)
                continue
            for build in phase.get("files", []):
                item = objects.get(build, {})
                name = f"package:{objects[item['productRef']]['productName']}" if "productRef" in item else located(item.get("fileRef"))
                if phase["isa"] == "PBXCopyFilesBuildPhase":
                    target.other.append([phase.get("dstSubfolderSpec"), phase.get("dstPath"), name, item.get("settings")])
                else:
                    target.files.add(name)
                    if "settings" in item:
                        target.other.append([name, item["settings"]])
        for folder in body.get("fileSystemSynchronizedGroups", []):
            group, outside = objects[folder], set()
            for exception in (objects[each] for each in group.get("exceptions", [])):
                if exception.get("target") != key:
                    raise ValueError("a synced folder lends files to another target, which this reader does not resolve")
                outside |= set(exception.get("membershipExceptions", []))
                target.other += [[name, value] for name, value in exception.items()
                                 if name not in ("isa", "target", "membershipExceptions") and value]
            target.folders[located(folder)] = [outside, set(group.get("explicitFolders", []))]
            if group.get("explicitFileTypes"):
                target.other.append(group["explicitFileTypes"])
        target.other += [objects[objects[each]["target"]]["name"] for each in body.get("dependencies", [])]
        target.other += [objects[each] for each in body.get("buildRules", [])]
        target.other.sort(key=repr)
        targets[body["name"]] = target

    project = {"settings": {}, "packages": [], "languages": []}
    for body in objects.values():
        if body.get("isa") == "PBXProject":
            project["settings"] = configurations(body.get("buildConfigurationList"))
            project["languages"] = [body.get("developmentRegion"), *sorted(body.get("knownRegions", []))]
        elif body.get("isa") in ("XCRemoteSwiftPackageReference", "XCLocalSwiftPackageReference"):
            project["packages"].append({name: value for name, value in body.items() if name != "isa"})
    project["packages"].sort(key=repr)
    return project, targets
