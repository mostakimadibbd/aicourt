import pytest

from app.case_zip import CaseError, load_case_zip
from tests.conftest import make_zip, sample_files


def test_sample_case_mapping():
    case = load_case_zip(make_zip(sample_files()), "sample.zip")
    roles = [(a.id, a.role) for a in case.agents]
    assert ("judge", "judge") in roles
    assert case.agent("judge").private_text is None
    assert [a.id for a in case.agents if a.role == "witness"] == ["witness_1_maya", "witness_2_tom"]
    assert [d.number for d in case.days] == [1, 2, 3]
    assert case.days[0].hear == ["police", "complainant_1"]
    assert case.days[1].hear == ["witness_1_maya", "witness_2_tom"]
    assert case.recall_day == 3
    assert "£420" in case.public_record_start
    assert "shown only to you" not in case.public_record_start
    assert len(case.score_points) == 5
    # Hear instructions are program-only, never part of a public release.
    assert all("Hear" not in r for d in case.days for r in d.releases)


def test_unknown_file_stops_upload():
    files = sample_files(); files["judge.txt"] = "secret judge notes"
    with pytest.raises(CaseError, match="Unknown file"):
        load_case_zip(make_zip(files))


def test_missing_file_stops_upload():
    files = sample_files(); del files["defense.txt"]
    with pytest.raises(CaseError, match="defense.txt"):
        load_case_zip(make_zip(files))


def test_missing_witness_and_truth_named():
    files = {k: v for k, v in sample_files().items()
             if not k.startswith("witness_") and not k.startswith("TRUTH_")}
    with pytest.raises(CaseError, match="witness"):
        load_case_zip(make_zip(files))


def test_unsafe_path_rejected():
    files = sample_files(); files["../evil.txt"] = "x"
    with pytest.raises(CaseError, match="Unsafe path"):
        load_case_zip(make_zip(files))


def test_very_large_file_rejected():
    files = sample_files(); files["prosecutor.txt"] = "x" * (300 * 1024)
    with pytest.raises(CaseError, match="too large"):
        load_case_zip(make_zip(files))


def test_duplicate_name_rejected():
    files = sample_files()
    data = make_zip({**files, "folder/prosecutor.txt": "other"})
    with pytest.raises(CaseError, match="same name"):
        load_case_zip(data)


def test_readme_without_public_record_rejected():
    files = sample_files(); files["00_README.txt"] = "Just notes, no public part."
    with pytest.raises(CaseError, match="PUBLIC RECORD"):
        load_case_zip(make_zip(files))


def test_hear_unknown_person_rejected():
    files = sample_files()
    files["day_releases.txt"] = files["day_releases.txt"].replace("Hear police, complainant_1", "Hear witness_9")
    with pytest.raises(CaseError, match="does not match"):
        load_case_zip(make_zip(files))


def test_one_top_folder_is_ok():
    files = {f"mycase/{k}": v for k, v in sample_files().items()}
    case = load_case_zip(make_zip(files))
    assert case.agent("prosecutor").private_text
