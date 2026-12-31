// Adds a quiz to each module of the demo courses. Safe to run again: modules with a quiz are left alone.
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { classes, modules, questions, quizzes } from '../db/schema';

/** The question, the correct answer, then the wrong ones. */
type Row = [prompt: string, correct: string, ...wrong: string[]];

/** By invite code, then by the title of the module. */
const courses: Record<string, Record<string, Row[]>> = {
    DEMOPY22: {
        'Python basics': [
            ['What does the = sign do in Python?', 'Gives a name to a value', 'States that two things are equal', 'Compares two values', 'Prints a value'],
            ['What is the type of 3.14?', 'float', 'int', 'str', 'bool'],
            ['What does this print?\n\ntotal = 0\nfor i in range(1, 4):\n    total += i\nprint(total)', '6', '10', '3', '4'],
            ['You don\'t know how many times to repeat something. Which loop fits best?', 'while', 'for', 'if', 'def'],
            ['word = "computer". What is word[0:4]?', 'comp', 'compu', 'omp', 'c'],
            ['How many guesses does bisection need at most to find a whole number from 1 to 100?', '7', '10', '50', '100'],
        ],
        'Building bigger programs': [
            ['What does a function give back if it has no return statement?', 'None', '0', 'An empty string', 'An error'],
            ['What happens to a variable created inside a function when the function ends?', 'It no longer exists', 'It becomes available everywhere', 'It is set to 0', 'It is saved for the next call'],
            ['What does this print?\n\na = [1, 2, 3]\nb = a\nb.append(4)\nprint(a)', '[1, 2, 3, 4]', '[1, 2, 3]', '[4]', 'An error'],
            ['Which of these can\'t be changed after it is made?', 'A tuple', 'A list', 'A dictionary'],
            ['What stops a recursive function from calling itself forever?', 'A base case', 'A docstring', 'A dictionary', 'An import'],
            ['Which of these can\'t be a key in a dictionary?', 'A list', 'A string', 'A number', 'A tuple of numbers'],
        ],
    },
    DEMOAL22: {
        Foundations: [
            ['When is an algorithm correct?', 'When it gives a correct output for every possible input', 'When it works for most inputs', 'When it runs quickly', 'When it uses little memory'],
            ['What does asymptotic notation describe?', 'How running time grows with the size of the input', 'The exact running time in seconds', 'The number of lines of code', 'The speed of the computer'],
            ['How long does it take to read an item by its index in a static array?', 'Constant time', 'O(log n)', 'O(n)', 'O(n log n)'],
            ['What is the cost of adding an item to the end of a dynamic array?', 'Constant, amortized', 'O(n) every time', 'O(log n) every time', 'O(n²)'],
            ['How many steps does binary search need in a sorted array of n items?', 'O(log n)', 'O(n)', 'O(n log n)', 'O(1)'],
            ['Which of these sorts in O(n log n) time in the worst case?', 'Merge sort', 'Selection sort', 'Insertion sort'],
        ],
        'Faster operations': [
            ['What is it called when two keys get the same slot in a hash table?', 'A collision', 'A rotation', 'A traversal', 'An overflow'],
            ['With h(k) = k mod 5, which two keys collide?', '12 and 7', '12 and 8', '7 and 16', '10 and 11'],
            ['How long does a lookup in a hash table with chaining take?', 'Expected constant time', 'O(log n) always', 'O(n log n)', 'O(n²)'],
            ['Which digit does radix sort start with?', 'The least significant', 'The most significant', 'The largest', 'Any digit, the order doesn\'t matter'],
            ['In which order does an in-order traversal visit a binary tree?', 'Left subtree, node, right subtree', 'Node, left subtree, right subtree', 'Left subtree, right subtree, node', 'Right subtree, node, left subtree'],
            ['What does the time of most operations on a binary tree depend on?', 'The height of the tree', 'The number of leaves', 'The value in the root', 'The size of the keys'],
        ],
    },
    DEMOCA22: {
        'What a derivative is': [
            ['A tangent line is the limit of which lines?', 'Secant lines', 'Parallel lines', 'Vertical lines', 'Normal lines'],
            ['What is the derivative of x⁵?', '5x⁴', 'x⁴', '5x⁵', '4x⁵'],
            ['What is the derivative of 1/x?', '−1/x²', '1/x²', 'ln x', '−1/x'],
            ['When is a function continuous at a point?', 'When its limit there equals its value', 'When it has a value there', 'When its derivative there is 0', 'When it is positive there'],
            ['What is the derivative of cos x, with x in radians?', '−sin x', 'sin x', '−cos x', 'cos x'],
            ['What is the derivative of x²·sin x?', '2x·sin x + x²·cos x', '2x·cos x', '2x·sin x − x²·cos x', 'x²·cos x'],
        ],
        'Rules for derivatives': [
            ['What is the derivative of sin(x²)?', '2x·cos(x²)', 'cos(x²)', '2·sin x·cos x', '−2x·cos(x²)'],
            ['Position is a function of time. What is its second derivative?', 'Acceleration', 'Speed', 'Distance', 'Force'],
            ['What is the slope of the circle x² + y² = 25 at the point (3, 4)?', '−3/4', '3/4', '−4/3', '4/3'],
            ['What is the derivative of arctan x?', '1/(1 + x²)', '1/(1 − x²)', '−1/(1 + x²)', 'sec² x'],
            ['Which function is its own derivative?', 'eˣ', 'xᵉ', 'ln x', '2ˣ'],
            ['What is the derivative of xˣ, for x greater than 0?', 'xˣ(ln x + 1)', 'x·xˣ⁻¹', 'xˣ·ln x', 'xˣ'],
        ],
    },
    DEMOEE22: {
        'Analysing circuits': [
            ['A 9 V battery is connected to a 450 Ω resistor. What is the current?', '20 mA', '50 mA', '2 mA', '4 A'],
            ['What does KVL say?', 'The voltages around any loop add up to zero', 'The currents into any node add up to zero', 'Voltage equals current times resistance', 'Power is always conserved in a resistor'],
            ['What does KCL say?', 'The currents flowing into any node add up to zero', 'The voltages around any loop add up to zero', 'All currents in a circuit are equal', 'Current only flows through resistors'],
            ['1 kΩ and 2 kΩ are in series with a 6 V source. What is the voltage across the 2 kΩ resistor?', '4 V', '2 V', '3 V', '6 V'],
            ['What does a Thévenin equivalent consist of?', 'A voltage source in series with a resistor', 'A current source in parallel with a resistor', 'Two resistors in parallel', 'A voltage source in parallel with a current source'],
            ['With superposition, what do you replace a voltage source with to switch it off?', 'A short circuit', 'An open circuit', 'A current source', 'A 1 Ω resistor'],
        ],
        'Going digital': [
            ['Why do digital systems use ranges of voltage instead of exact values?', 'So signals survive noise', 'To use more power', 'To make signals louder', 'Because voltage can\'t be measured'],
            ['Which gate is enough on its own to build any combinational logic?', 'NAND', 'AND', 'OR', 'XOR'],
            ['What is the output of a NAND gate when both inputs are 1?', '0', '1'],
            ['In the simple model, what controls the switch in a MOSFET?', 'The gate voltage', 'The drain current', 'The temperature', 'The pull-up resistor'],
            ['Two switches in series with a pull-up resistor make which gate?', 'NAND', 'NOR', 'OR', 'XOR'],
            ['Which method does not work for a circuit with a diode?', 'Superposition', 'The node method', 'KVL', 'A load line'],
        ],
    },
};

let added = 0;
await db.transaction(async (tx) => {
    for (const [inviteCode, byModule] of Object.entries(courses)) {
        const found = await tx
            .select({ id: modules.id, title: modules.title, classId: classes.id, course: classes.name })
            .from(modules)
            .innerJoin(classes, eq(modules.classId, classes.id))
            .where(eq(classes.inviteCode, inviteCode))
            .for('update', { of: modules });
        for (const [title, rows] of Object.entries(byModule)) {
            const module = found.find((row) => row.title === title);
            if (!module) {
                console.log(`Skipped: no module "${title}" in the course with code ${inviteCode}`);
                continue;
            }
            if (await tx.$count(quizzes, eq(quizzes.moduleId, module.id))) {
                console.log(`Skipped: ${module.course}, ${title} already has a quiz`);
                continue;
            }
            const [quiz] = await tx
                .insert(quizzes)
                .values({
                    classId: module.classId,
                    moduleId: module.id,
                    title: `Quiz: ${title}`,
                    instructions: `<p>${rows.length} questions about this module. Take your time, and try again if you don't pass.</p>`,
                    maxAttempts: null,
                    retryWaitMinutes: 10,
                    shuffle: true,
                    status: 'published',
                })
                .returning({ id: quizzes.id });
            await tx.insert(questions).values(rows.map(([prompt, correct, ...wrong], index) => {
                // Spread out, so the correct answer isn't always in the same place.
                const correctOption = (index * 3 + title.length) % (wrong.length + 1);
                return {
                    quizId: quiz!.id, type: 'multiple_choice' as const, prompt, points: 1, position: index + 1,
                    options: [...wrong.slice(0, correctOption), correct, ...wrong.slice(correctOption)], correctOption,
                };
            }));
            added += 1;
            console.log(`Added: ${module.course}, ${title}`);
        }
    }
});
console.log(`${added} quizzes added.`);
await pool.end();
