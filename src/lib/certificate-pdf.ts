import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';

const { resolve } = createRequire(import.meta.url);
const BOLD = 'bold', REGULAR = 'regular', SINHALA = 'sinhala', TAMIL = 'tamil';
// TTF only: pdfkit leaves the letters of WOFF2 fonts out, without an error.
// The fonts built into PDF only cover Western European letters, which would garble many names.
export const FONTS = {
    [REGULAR]: resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'),
    [BOLD]: resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'),
    [SINHALA]: resolve('@expo-google-fonts/noto-sans-sinhala/700Bold/NotoSansSinhala_700Bold.ttf'),
    [TAMIL]: resolve('@expo-google-fonts/noto-sans-tamil/700Bold/NotoSansTamil_700Bold.ttf'),
};

const INK = '#0f172a', MUTED = '#475569', ACCENT = '#4d7c0f';

export type CertificateDetails = {
    code: string;
    learnerName: string;
    courseName: string;
    issuedAt: Date;
    /** The public page where anyone can check it. */
    url: string;
};

type Pdf = InstanceType<typeof PDFDocument>;

/** Words in another script need another font, so a line can mix them. */
const fontFor = (word: string, fallback: string) =>
    /\p{Script=Sinhala}/u.test(word) ? SINHALA : /\p{Script=Tamil}/u.test(word) ? TAMIL : fallback;

/** One centred line, made smaller if it wouldn't fit. */
const centred = (doc: Pdf, text: string, y: number, size: number, options: { font?: string; color?: string } = {}) => {
    const { font = REGULAR, color = INK } = options;
    const words = text.split(/(\s+)/).filter(Boolean).map((word) => ({ word, font: fontFor(word, font) }));
    const widths = (at: number) => words.map((item) => doc.font(item.font).fontSize(at).widthOfString(item.word));
    const total = (list: number[]) => list.reduce((sum, width) => sum + width, 0);

    const room = doc.page.width - 160;
    const fitted = size * Math.min(1, room / total(widths(size)));
    const sizes = widths(fitted);
    let x = (doc.page.width - total(sizes)) / 2;
    doc.fillColor(color);
    for (const [index, item] of words.entries()) {
        doc.font(item.font).fontSize(fitted).text(item.word, x, y, { lineBreak: false, baseline: 'alphabetic' });
        x += sizes[index]!;
    }
};

export const certificateDate = (date: Date) =>
    new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(date);

export const renderCertificate = ({ code, learnerName, courseName, issuedAt, url }: CertificateDetails) =>
    new Promise<Buffer>((done, fail) => {
        const doc = new PDFDocument({
            size: 'A4', layout: 'landscape', margin: 0, lang: 'en',
            info: { Title: `Certificate: ${courseName}`, Author: 'LearnWise', Subject: `Certificate ${code}` },
        });
        const chunks: Buffer[] = [];
        doc.on('data', (chunk: Buffer) => chunks.push(chunk));
        doc.on('end', () => done(Buffer.concat(chunks)));
        doc.on('error', fail);
        for (const [name, path] of Object.entries(FONTS)) doc.registerFont(name, path);

        const { width, height } = doc.page;
        doc.rect(0, 0, width, height).fill('#fcfdf8');
        doc.rect(24, 24, width - 48, height - 48).lineWidth(3).stroke(ACCENT);
        doc.rect(32, 32, width - 64, height - 64).lineWidth(0.75).stroke(ACCENT);

        centred(doc, 'LearnWise', 96, 20, { font: BOLD, color: ACCENT });
        centred(doc, 'Certificate of completion', 158, 34, { font: BOLD });
        centred(doc, 'This certifies that', 212, 14, { color: MUTED });
        centred(doc, learnerName, 262, 32, { font: BOLD });
        doc.moveTo(width / 2 - 170, 280).lineTo(width / 2 + 170, 280).lineWidth(0.75).stroke('#cbd5e1');
        centred(doc, 'has successfully completed the course', 312, 14, { color: MUTED });
        centred(doc, courseName, 356, 25, { font: BOLD });
        centred(doc, `Issued by LearnWise on ${certificateDate(issuedAt)}`, 408, 13);
        centred(doc, `Certificate number ${code}`, 478, 11, { font: BOLD });
        centred(doc, `Check that it's real: ${url}`, 500, 10, { color: MUTED });
        doc.link(100, 486, width - 200, 20, url);
        doc.end();
    });
