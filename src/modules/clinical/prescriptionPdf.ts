import PDFDocument from 'pdfkit';
import type { Prescription, PrescriptionItem, User, DoctorProfile } from '@prisma/client';

export function renderPrescriptionPdf(
  rx: Prescription & { items: PrescriptionItem[]; doctor: User & { doctorProfile: DoctorProfile | null }; patient: User },
  hospitalName: string | null,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: 'SmartDoc prescription' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Helvetica-Bold').fontSize(22).text('SmartDoc');
    doc.font('Helvetica').fontSize(10).fillColor('#555').text(hospitalName ?? 'Telehealth consultation');
    doc.moveDown();
    doc.fillColor('#000').fontSize(16).font('Helvetica-Bold').text('Prescription');
    doc.font('Helvetica').fontSize(10).text(`Reference: ${rx.id.slice(0, 8).toUpperCase()}    Issued: ${rx.issuedAt.toLocaleString('en-NG')}`);
    doc.moveDown();
    doc.fontSize(11).text(`Patient: ${rx.patient.firstName} ${rx.patient.lastName}`);
    doc.text(`Prescriber: Dr ${rx.doctor.firstName} ${rx.doctor.lastName}${rx.doctor.doctorProfile ? ` (MDCN ${rx.doctor.doctorProfile.mdcnLicenseNumber})` : ''}`);
    doc.moveDown();

    rx.items.forEach((it, i) => {
      doc.font('Helvetica-Bold').fontSize(12).text(`${i + 1}. ${it.drugName}${it.strength ? ` ${it.strength}` : ''}`);
      doc.font('Helvetica').fontSize(11).text(
        [`Dose: ${it.dose}`, it.route ? `Route: ${it.route}` : null, `Frequency: ${it.frequency}`, it.durationDays ? `Duration: ${it.durationDays} days` : null]
          .filter(Boolean)
          .join('   '),
      );
      if (it.instructions) doc.text(`Instructions: ${it.instructions}`);
      doc.moveDown(0.5);
    });
    if (rx.notes) {
      doc.moveDown().font('Helvetica-Bold').text('Notes');
      doc.font('Helvetica').text(rx.notes);
    }
    if (rx.revokedAt) doc.moveDown().fillColor('#c00').font('Helvetica-Bold').text('REVOKED — do not dispense');
    doc.moveDown(2).fillColor('#777').fontSize(9).text('Issued through SmartDoc. Pharmacists can verify this prescription with the reference above.');
    doc.end();
  });
}
