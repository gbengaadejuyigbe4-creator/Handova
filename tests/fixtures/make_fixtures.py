"""
Generates the small synthetic PDFs used by tests/extract-emr.test.js.

Everything here is invented. No real patient, no real record. Run again only if a
fixture needs to change:   python3 tests/fixtures/make_fixtures.py
Requires: pip install reportlab
"""
from pathlib import Path
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

OUT = Path(__file__).parent

HEADER = "SYNTHETIC TEST RECORD - NOT A REAL PATIENT"

FIXTURES = {
    "improving.pdf": [
        HEADER,
        "12/03/26 Admitted with severe malaria",
        "Ass: severe malaria with hypertension",
        "Plan: IV artesunate 120mg, monitor vitals",
        "Patient improving, afebrile and tolerating oral feeds",
        "Responding well to treatment, alert and ambulating",
        "BP: 120/80 pulse: 80 temp: 36.8",
    ],
    "deteriorating.pdf": [
        HEADER,
        "12/03/26 Admitted with sepsis",
        "Ass: sepsis, deteriorating",
        "Patient deteriorating and now unresponsive",
        "Condition worsening, escalated to the physician",
        "BP: 80/50 pulse: 130 temp: 39.5",
    ],
    "surgery.pdf": [
        HEADER,
        "Laparotomy done for perforated appendicitis",
        "Post operative day 2",
        "Patient stable, tolerating oral feeds, afebrile",
    ],
    # Invented names only. The patient name sits in a header line with no medical words, which the
    # old keyword filter dropped, while two doctors' names sit in consultation lines that it kept.
    "names.pdf": [
        HEADER,
        "Patient Name: Ngozi Testpatient   Age: 34 years   Sex: Female",
        "Ward: Female Medical   Bed: 4",
        "12/03/26 Admitted with severe malaria",
        "Consultation seen by: Dr Adewale Fakedoctor",
        "Ass: severe malaria",
        "Plan: IV artesunate 120mg, monitor vitals",
        "Reviewed by Dr. Bisi Notreal, Consultant Physician",
        "BP: 120/80 pulse: 80 temp: 36.8",
    ],
    # Three timed sets of vitals, newest first as the hospital system lists them. Invented values.
    "timeline.pdf": [
        HEADER,
        "vitalsigns",
        "13/03/26 08:00 am",
        "BP: 120/80 pulse: 80 temp: 36.8",
        "12/03/26 02:30 pm",
        "BP: 130/85 pulse: 92 temp: 37.4",
        "12/03/26 08:15 am",
        "BP: 150/95 pulse: 104 temp: 38.2",
        "Drug admin",
        "12/03/26 09:00 am",
        "Tab Paracetamol 1g stat",
    ],
    # A lab card layout like the hospital export: a card header with the date and time, then rows of test name,
    # value with unit, and the lab's printed range, each on its own line. Browser print furniture is included.
    # All names and numbers are invented.
    "labs.pdf": [
        HEADER,
        "12/17/26, 11:30 AM Medikal HMS",
        "https://example.invalid/nursing/patient/0/medical-records",
        "Ass: acute kidney injury, query sepsis",
        "Plan: IV fluids, monitor urine output",
        "LabThu, Dec 17, 2026, 11:27 AM",
        "INVESTIGATIONRESULTREFERENCE RANGE",
        "Creatinine",
        "184.9 \u00b5mol/L",
        "62 - 115",
        "Sodium (Na+)",
        "140.2 mmol/L",
        "135 - 145",
        "Potassium (K+)",
        "4.0 mmol/L",
        "3.5 - 5.1",
        "Chloride (Cl-)",
        "9.3 mmol/L",
        "98 - 107",
        "eGFR",
        "33 mL/min/1.73m",
        ">90",
        "EUCR",
        "Pending",
        "STAFF MEMBER",
        "ESTHER FAKENURSE",
        "LabThu, Dec 17, 2026, 11:24 AM",
        "INVESTIGATIONRESULTREFERENCE RANGE",
        "LIVER FUNCTION TEST",
        "Albumin",
        "27.3 g/L",
        "35 - 50",
        "Direct Bilirubin",
        "2.48 mg/dL",
        "UP TO 0.3",
        "NursingThu, Dec 17, 2026, 11:20 AM",
        "BP: 120/80mmHg",
        "PR:88bpm",
        "SP02: 97%",
        "TEMP: 37.1",
        "RR: 22cpm",
    ],
    # A long record: far more than the reader keeps, with a lab card at the very END (past the cut).
    "long.pdf": [HEADER, "Ass: pneumonia"]
    + [f"Plan: continue IV fluids and monitor vitals, review number {n}" for n in range(700)]
    + [
        "LabThu, Dec 17, 2026, 11:27 AM",
        "INVESTIGATIONRESULTREFERENCE RANGE",
        "Creatinine",
        "184.9 \u00b5mol/L",
        "62 - 115",
    ],
    # Vital lines with no unit, and no other medical word on the line, which the old keyword filter dropped.
    # (No "Ass:" line: the diagnosis scan copies the three lines after one, which would hide the filter being tested.)
    "vitals-bare.pdf": [
        HEADER,
        "PR: 88",
        "RR: 22",
        "SP02: 97",
        "RBS: 6.1",
    ],
    # A lab card whose header is a numeric date. The browser header on the page shows the month comes first.
    "labs-numeric.pdf": [
        HEADER,
        "12/17/26, 11:30 AM Medikal HMS",
        "Laboratory 03/04/2026 09:15",
        "Urea",
        "5.0 mmol/L",
        "2.5 - 7.5",
    ],
    "blank.pdf": [],  # a page with no text at all, like a picture-only export
}

for name, lines in FIXTURES.items():
    c = canvas.Canvas(str(OUT / name), pagesize=A4, invariant=1)
    # Padding in the metadata (invisible, not page text). The PDF reader the server uses
    # misreads files under about 4 KB (probably because of how Node pools small buffers). Real
    # folios are always far larger, so the fixtures are padded to behave like them.
    c.setSubject("synthetic test fixture " * 400)
    y = 800
    for line in lines:
        if y < 40:  # long records continue on a new page
            c.showPage()
            y = 800
        c.drawString(40, y, line)
        y -= 16
    c.showPage()
    c.save()
    print("wrote", name)
