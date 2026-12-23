//! Rupee amounts (`app/src/lib/format.ts`), grouped the Indian way: 12,34,567.89.

/// `n.toLocaleString('en-IN', { maximumFractionDigits })`.
pub(crate) fn indian(n: f64, fraction_digits: usize) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    let sign = if n.is_sign_negative() { "-" } else { "" };
    if n.is_infinite() {
        return format!("{sign}∞");
    }
    // Rounds the shortest decimal form half up, as the browser does: 1.005 is 1.01.
    let text = n.abs().to_string();
    let (whole, fraction) = text.split_once('.').unwrap_or((&text, ""));
    let mut digits: Vec<u8> = whole.bytes().chain(fraction.bytes()).collect();
    let mut point = whole.len();
    let keep = point + fraction_digits;
    if digits.len() > keep {
        let up = digits[keep] >= b'5';
        digits.truncate(keep);
        if up {
            let mut at = digits.len();
            loop {
                if at == 0 {
                    digits.insert(0, b'1');
                    point += 1;
                    break;
                }
                at -= 1;
                if digits[at] == b'9' {
                    digits[at] = b'0';
                } else {
                    digits[at] += 1;
                    break;
                }
            }
        }
    }
    let mut out = String::from(sign);
    for (at, digit) in digits[..point].iter().enumerate() {
        let left = point - at;
        if at > 0 && (left == 3 || (left > 3 && left % 2 == 1)) {
            out.push(',');
        }
        out.push(char::from(*digit));
    }
    let end = digits[point..]
        .iter()
        .rposition(|digit| *digit != b'0')
        .map_or(point, |last| point + last + 1);
    if end > point {
        out.push('.');
        out.extend(digits[point..end].iter().map(|digit| char::from(*digit)));
    }
    out
}

/// An amount as the screens show it: `₹1,250.5`.
pub fn money(n: f64) -> String {
    let n = if n.is_nan() || n == 0.0 { 0.0 } else { n };
    format!("₹{}", indian(n, 2))
}
