// The Rust core (rust/core/src/parse) must read a sentence exactly as this app does.
//  - EMBER_WRITE_FIXTURES=1 writes rust/core/tests/fixtures/parse.json, which `cargo test -p ember-core` replays.
//  - Without it, this checks that the app still gives what the file says, so a change here is noticed.
// Every sentence is made up for the test. Times are in India's time zone.
import 'fake-indexeddb/auto'
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, expect, test, vi } from 'vitest'
import type { RecordType } from '../types'

vi.hoisted(() => { process.env.TZ = 'Asia/Kolkata' })
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('../store/vault', () => ({ newId: () => 'id', dataKey: () => new Uint8Array(32), useVault: { getState: () => ({ records: {} }) } }))
vi.mock('../sync/server', () => ({ serverLink: async () => undefined, serverInbox: {}, upgradeDeviceLogin: async () => null }))
vi.mock('../sync/serverNative', () => ({ enableServerBackground: async () => {} }))

const { parseQuick, fmtDay, fmtWhen, guessCategory, REMINDER_REQUEST } = await import('./parse')
const { everyLabel, everySlots, parseEvery, withWindow } = await import('./every')
const { blank } = await import('./blank')
const { lockedNote } = await import('../sync/inboxSync')

const FIXTURE = new URL('../../../rust/core/tests/fixtures/parse.json', import.meta.url)
const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m - 1, d, h, min).getTime()

const NOWS: Record<string, number> = {
  morning: at(2026, 12, 14, 8, 15), // Monday
  noon: at(2026, 12, 13, 12, 50), // Sunday
  evening: at(2026, 12, 14, 16, 30),
  midnight: at(2026, 12, 23, 23, 58),
  monthEnd: at(2027, 1, 31, 10, 0),
  feb28: at(2027, 2, 28, 21, 40),
  leapDay: at(2028, 2, 29, 9, 5),
  sunday: at(2026, 12, 20, 5, 30),
  yearEnd: at(2026, 12, 31, 18, 45),
}

const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '')

// Every sentence the other tests use.
const FROM_TESTS = lines(`
kal 5 baje bijli bill 1200
roz raat 9 baje BP ki dawai yaad dilana
har roz subah 7 baje gym jana
200 ka petrol
rahul ko 500 udhaar diye
passport almari ke upar wale drawer me rakha hai
maa ka birthday 5 march
friday 3pm dentist appointment
mujhe ramesh ko 300 dene hain
rahul se 500 lene hain
ramesh se 200 liye
dopahar 12.55 pe mujhe padhna hai
12:55 pe padhna hai
shaam 6:30 gym
2 min baad paani peena
1 ghante me call karna
in 30 minutes chai
petrol 500
aadhe ghante baad nikalna hai
har somvar gym
netflix 649 har mahine 20 tarikh
salary aayi 45000
bp ki goli subah 8 aur raat 8 baje
next friday party
rent due jan 31
dentist next month
rahul ko 2000 udhaar diye
mujhe har 1 ghante mein paani peene ki yaad dilana
har 30 min subah 10 se shaam 6 tak stretch karna
har 1 ghante paani peena
har ghante pani
har 15 min stretch
har aadhe ghante aankh band
har do ghante
every 30 minutes drink water
hourly
har 5 min
har roz gym
kal 5 baje call
har 1 ghante subah 9 se raat 9 tak paani
har 1 ghante 9 se 5 tak
every 2 hours from 10am to 6pm
har ghante subah se shaam tak
har 1 ghante 24 ghante
har ghante din raat
har 2 ghante raat 10 se subah 2 tak paani
har ghante 9 se 9 tak
remind me to drink water in every 30 mins daily in the interval of 8am to 11pm
every 45 min check posture between 10am and 6pm
every hour stretch from 9 till 5
every 30 min water between 9 and 6
every hour drink water from morning to night
every hour water from 10pm to 2am
har ghante paani 10 baje se 6 baje ke beech
har ghante paani 10 aur 6 ke beech
har 2 ghante walk subah se shaam tak
har ghante paani dopahar 2 se shaam 6 tak
raat 12 baje geyser band karna
300 chai pe kharch
kal 5 baje dentist
500 Ramesh ko dena hai
10 minute baad gas band karna
Dekh ye https://example.com/a
har 2 ghante paani peena
remind me to call mom tomorrow at 6pm
kal shaam 6 baje mummy ko call karna yaad dilana
20 min baad oven check karna
remind me every day at 9pm to take vitamins
every monday at 10am team meeting
har somvar subah 10 baje meeting
250 lunch pe kharch hue
paid 1200 for electricity bill
got salary 50000
borrowed 2000 from amit
netflix bill 199 every month on 5th
my passport expires on 12 march 2030
mom's birthday is on 4 june
take crocin 500 twice a day after food
crocin din mein do baar khana khane ke baad
buy milk
doodh lana hai
remind me to pay rent on the 1st of every month
remind me day after tomorrow at 11 to renew insurance
parso 11 baje insurance renew karna
agle shukrawar shaam ko tickets book karni hai
remind me at 7 to go to the gym
set a reminder for 8:30 tonight to call papa
wake me up tomorrow at 6am
har ravivar kamra saaf karna
20 tareekh ko credit card ka 4500 bill bharna
petrol 500 dalwaya
i gave 1000 to priya
priya ne 500 wapas kiye
driving licence 5/8/2031 ko expire ho raha hai
subah shaam BP ki goli lena
submit assignment by friday 5pm
remind me every 2 hours to stretch from 10 am to 7 pm
har 15 minute mein aankhon ko aaram dena 10 se 6 ke beech
hi
Hi
Hi lol
hii
hello
hey there
Hey Ember!
good morning
gm
thanks
thank you bhai
ok
okay thanks
hmm
haha
kaise ho
kya haal hai
how are you?
namaste ji
bye
test
hi ko 5 baje call karna
ok kal 10 baje bank jaana
thank you card kharidna
good morning alarm 6 baje
ok 200 chai pe kharch
`)

const HINGLISH = lines(`
kal subah doodh lana
kal subah 8 baje doodh lana hai
parso shaam ko mandir jana
aaj raat ko kapde dhone hain
aaj shaam 7 baje sabzi lene jana
abhi paani ki motor band karo
agle hafte bank jana hai
agle somvar office me report deni hai
agli shukrawar ko dosto se milna
is ravivar ghar ki safai
ravivar ko dadi ke ghar jana
itvaar subah cricket khelna
mangalvar ko hanuman mandir
budhvar 4 baje tuition
guruvar ko gas cylinder book karna
veervar shaam ko meeting
shanivar raat movie dekhni hai
shukrawar 6 baje namaz
somwar se diet shuru karni hai
3 din baad kitab wapas karni hai
10 din me passport banwana hai
2 din later plumber ko bulana
15 tarikh ko LIC premium bharna
5 tareekh ko kiraya dena hai 8000
ko 7 tarik ko salary aani hai
1st ko maid ko paise dene hain
25th ko shaadi me jana
on the 3rd of next month car service
10 baje school fees jama karni hai
dopahar 2 baje khana
dopahar me so jana
raat 10:30 baje alarm lagana
raat 2 baje flight hai
subah 4 baje uthna hai
subah 12 baje kuch nahi
shaam ko 5 bje chai
5 bje nikalna hai
7 baje jim
sham 7.45 pe aarti
12 baje lunch
11 45 pe train hai
9 30 baje standup
aadha ghanta baad oven band karo
dedh ghante me wapas aana hai
dhai ghante baad dawai
ek ghante baad yaad dilana
45 min me pizza nikalna
30 minute baad kapde sukhana
2 ghante baad phone charge se hatana
10 mins baad chai utarna
15 minat baad doodh dekhna
5 minit me nikal
remind me 20 min paani
yaad dilana 10 min me gas
mujhe yaad dila dena kal 9 baje form bharna
alarm laga do subah 6 baje
alarm lagado kal 5 baje
reminder set karo shaam 4 baje
reminder laga de raat 11 baje phone charge
timer lga do 12 min
har roz raat 10 baje diary likhna
rozana subah yoga karna
roz 6 baje walk
har din 2 litre paani peena
har hafte kamre ki safai
har week gaadi dhona
har mahine 5 tarikh ko EMI 12000 bharni hai
har saal 2 october ko Gandhi Jayanti
mahine ki 10 tarikh ko recharge
har shanivar market jana
har mangalwar vrat
har sunday maa ko call
har itwar subah 9 baje car wash
chai 20
chai pe 30 rupaye
samosa 45 rs
auto ka 80
rickshaw wale ko 60 diye
sabzi 350
doodh 66 ka
kirana 2,450
bijli ka bill 2300 bhar diya
gas cylinder 1100 ka bharwaya
mobile recharge 299 kiya
jio recharge 239
airtel ka 399 wala recharge karna hai
wifi ka bill 999
ghar ka kiraya 15000
kiraya 15k dena hai
1.5 lakh ki bike
2 lakh salary
5k udhaar diye sonu ko
sonu ko 5k diye
rs 500 ka petrol dalwaya
₹1,200 shopping
₹ 75 parking
750rs dawai
1200/- ka fine
12.50 ki toffee
3k rent
100 rupee chanda
paanch sau ka note
swiggy se 420 ka khana
zomato 380
amazon se 1,299 ka mixer
flipkart 899 kapde
myntra order 2,100
uber 245
ola cab 310
metro card 500
diesel 2000
movie ticket 450
netflix 649
spotify 119 har mahine
hotstar renew karna 1499
insurance 12,500 ka bharna hai
loan ki kist 8450
school ki fees 25000
doctor ki fees 700
hospital me 3500 lage
pharmacy se 260 ki dawai li
50 ka recharge
refund aaya 1299
cashback 25 mila
bonus 10000 aaya
papa ne 2000 bheje
maa se 500 liye
bhai ko 1000 udhaar diye the
amit ko 250 dene hain
neha se 1500 lene hain
dukan wale ko 340 dena hai
kiran se 700 udhar liya
mohit ne 900 wapas kiye
ramu ko 2000 advance diya
suresh ko 450 de diye
sunita se 5000 le liye
vikas ko kal 300 dene hain
pooja se agle hafte 800 lene hain
rohit ko 1200 udhaar diya 5 tarikh tak
udhaar 500
chabi drawer me rakhi hai
chabi table par rakhi hai
charger bedroom me hai
chashma sofa ke neeche rakha hai
RC book almari me rakha hai
pan card file ke andar rakha
marksheet blue folder me rakhi
gehne locker me rakhe hain
remote TV ke niche hai
maine purse bag mein rakha
meri diary study table pe rakhi hai
mera wallet car me hai
spare key neighbour ke paas rakhi
umbrella rakha hai
passport rakh diya
papa ka chashma fridge ke upar hai
certificates trunk me placed hai
bijli ka meter gate ke paas hai
dawai ka dabba kitchen me rakha
note: wifi password router ke peeche likha hai
note karo ki gaadi ki service 40000 km par
likh lo: dudhwale ka hisaab 1200
likho kal ki meeting cancel
yaad rakh lo - locker number 42
yaad rakh mummy ko thyroid hai
naya note banao trip ka kharcha: hotel 4000, train 1200
ek note likho bachpan ki yaadein bahut pyari thi aur woh din wapas nahi aayenge kabhi
note bana do: grocery list - atta, chawal, dal
add note recipe: paneer butter masala
new note ideas for diwali gifts
create note: meeting points
save my blood group is B+
note
likho
papa ka birthday 12 jan
Rahul ki bday 3 september
didi ka janamdin 29 feb
meri anniversary 14 feb ko hai
shaadi ki anniversary 2 dec
car insurance expiry 30 june
passport ki validity 2032 me khatam hogi
licence expire ho raha hai 15 aug
domain expires 1st march
FD mature nahi balki expire 10/11/2027
bhai ka janmdin kal hai
aaj maa ka birthday hai
dost ka bday parso
bijli bill 1800 25 tarikh
paani ka bill bharna hai
LIC premium bharna
phone ka recharge khatam, recharge karna
rent dena hai 5 tarikh ko
maintenance 2500 har mahine 10 tarikh
broadband ka bill kal tak
emi 5600 due 7th
school fees 12000 15 april tak
gas booking kal
credit card bill 8,990 on 22nd
bill bhar diya 450
kal bill pay kar diya 600
aaj 200 kharch hue
kal 500 ka petrol dalwaya
parso ki party me 1500 kharch
crocin lena hai raat ko
BP ki goli subah
sugar ki dawa din me do baar
thyroid tablet roz subah khali pet
vitamin D capsule har ravivar
cough syrup teen baar din me
calcium ki goli khana khane ke baad
insulin injection khane se pehle subah shaam
dolo 650 din mein teen baar
azithral 500 once a day
ORS din me 3 baar
meds lene hain 8 baje aur 10 baje
dava raat 9:30
aankh ki drop dawai dopahar aur raat
iron tablet after lunch
antibiotic 2 times a day
multivitamin one time per day
goli khani hai
urgent: boss ko mail karna hai
zaroori kaam hai kal 11 baje
important document scan karna
jaruri hai bank jana
gaadi service karwani hai agle mahine
report submit karni hai 5 din me
mummy ko hospital le jana kal dopahar
bache ko school se lena 1:30 baje
dhobi ko kapde dene hain
newspaper wale ko paise
ghar pe mehman aayenge shaam 8 baje
tumhara kaam ho gaya
kuch nahi bas aise hi
paudhon ko paani dena har subah
kutte ko khana khilana raat 8
pdhai karni h 2 ghnte
exam hai 18 march ko
interview 11:00 am kal
result 25 may ko aayega
tatkal ticket 10 baje book karna
IPL match shaam 7.30
standup at 10
call at 6 to plumber
meet Rakesh at 17:45
subah 8 aur raat 8 baje dawai
subah 7:15 aur shaam 7:15 walk
shaam 6 baje se 8 baje tak class
5 se 6 baje tak padhai
`)

const HINDI = lines(`
कल सुबह दूध लाना है
आज शाम को सब्ज़ी लानी है
परसों 5 बजे डॉक्टर के पास जाना
रोज़ सुबह योग करना
माँ का जन्मदिन 5 मार्च
बिजली का बिल 1200 रुपये
राहुल को 500 उधार दिए
पेट्रोल ₹300
चाय 20 रुपये
हर घंटे पानी पीना याद दिलाना
हर 2 घंटे आँखें धोना
10 मिनट बाद गैस बंद करना
चाबी अलमारी में रखी है
दवाई रात 9 बजे
note: घर का पता नया है
कल 5 baje बिल भरना
kal बाज़ार jana hai 7 pm
मम्मी ko call करना tomorrow 8am
किराया 15k 5 tarikh
यह एक लंबा वाक्य है जिसमें कोई तारीख या समय नहीं है बस बातें हैं
क्षेत्र वाला काम
श्रीमान को पत्र लिखना है friday
₹५०० का सामान
५ बजे मिलना
सोमवार को बैंक
`)

const ENGLISH = lines(`
call the electrician
call John tomorrow
call John tomorrow at 5
dentist at 4pm
dentist at 16:00
meeting at 9:30am
lunch with Sara at 1 pm
gym at 6
wake up at 5
pay the maid on 1st
submit report next monday
submit report this friday
submit report coming saturday
party on sunday night
dinner tonight at 9
water the plants every evening
take out the trash every tuesday
team sync weekly on wed 11am
review goals monthly
renew domain yearly
clean the car every weekend
check mail every weekday
backup laptop next weekend
visit doctor on thurs
visit doctor on tues at 4
visit doctor thur 9am
dentist jan 31
dentist january 5th
dentist march 5, 2027
conference dec 25-28
conference march 5 to 8
conference from jan 5 to jan 10
trip 5-7 june
trip first of march
trip twenty first march
trip 25-dec
trip 25dec
trip 25/dec/2027
holiday dec 24 to jan 2
file taxes by july 31
file taxes before jul 31 2027
sale in march
sale in march 2027
sale march 2027
sale 2027 march
plan for may
may the force be with you
march forward
mar 3 flight
may 5 wedding
sept 12 reunion
oct. 2 holiday
due 2027 3 5
due 2027/03/05
due 2027-03-05
due 2027-03-05t14:30
due 2027.03.05
exam 15.3.2027
exam 15/3
exam 3-4-27
build v1/2 release
release 12/2027
in 2 days call bank
in two days call bank
in 3 weeks visit home
in a week pay deposit
in one month review
in 2 months renew
in a year check policy
in an hour leave
in half an hour leave
in few days reply
in a few minutes go
in a couple of days ship
in several weeks
in 45 seconds
in 1.5 hours call
within 5 days return the book
for 2 hours study
for the day rest
2 weeks trip planning
10 minutes walk
3 hours of reading
5 years plan
buy 5 m cloth
add 2 d batteries
send 300 s clip
6 mo subscription check
1 quarter review
2 days ago I paid
3 weeks later follow up
5 days from now inspect
2 hours after lunch call
10 years out
2 days after jan 5 ship
3 days before march 10 pack
1 week from march 1 submit
jan 5 +2 days
friday +1 week
next 5 days fast
next few weeks train
last 2 days summary
past 3 months review
after 2 weeks check stitches
+2d follow up
+ 3 hours ping
- 5 items left
this month budget
next month rent
next month at noon
next year goals
last week report
after this week start
this year resolution
this weekend hike
next weekend hike
end of month close books
end of the month close books
last day of month settle
end of march audit
last day of february audit
end of next week deadline
end of next month deadline
end of this year party
end of april next year
now water the plants
submit it now
yesterday grocery run
overmorrow parcel
last night notes
noon meeting
lunch at noon
midnight snack
call at midnight
midday break
meet at noon ist
meet at noon get snacks
meet at midnight art show
call 5 to 6
call from 5 to 6pm
call from 5
call from 930
be there 930am
shift 1800 onwards
shift 930 to 1030
office 9-5
office 9am-5pm
office 9 to 5 pm
class 5 to 7 in the morning
class 4 in the afternoon
study 11 at night
open 5 o clock
open 5 o'clock
meet 2 a few friends
get 5 a day
score 5p game
order 25 boxes
order 2500 boxes
flat number 12
room 5-6 people
chapter 3.5 reading
version 2.0 release
read page 45 to 50
call 9876543210
pin 4321 note
code is 007
i paid 250 for coffee
spent 1,500 on groceries yesterday
received 20000 salary
refund of 450 credited
lent 500 to Arjun
gave 2,000 to the carpenter
borrowed 300 from Meera
paid the electricity bill
electricity bill 2,340 due friday
phone bill due on 18th
rent 18000 on 3rd every month
gym fees 1200 monthly
amazon prime renewal 1499 next month
car insurance renewal in 2 weeks
youtube premium 129
internet broadband 799 due tomorrow
my bike service is on 14th
John's anniversary 7 july
license validity 3 march 2029
warranty expiry 2 years
passport is in the blue suitcase
keys kept on the fridge
documents are placed under the bed
the spare remote is in the drawer
glasses are on the table
take medicine after dinner
take 2 tablets thrice a day
syrup before breakfast
injection once every day
capsule 3 times a day
medicine two times per day at night
note: the gate code is 4411
note buy stamps next week
add a note about the plumber
remember to breathe
set a timer 10 minutes
set timer 25 min for eggs
set reminder to stretch in 40 minutes
remind me in 3 hours to check the oven
remind me to sleep by 11 pm
finish homework before 8pm
email landlord till friday
urgent fix the leaking tap today
important call with CA on 30th
pay 500 rs to Ravi tomorrow
every 20 minutes look away
every hour stand up all day
every 2 hrs drink water round the clock
every 3 hours feed the baby day and night
every 30 mins walk 24x7
hourly posture check from 9am to 5pm
each 45 min break between 11 and 4
hr 2 ghante stretch
lent Rahul 500
loaned amit 1200 for the trip
lent the 500 to Neha
Rahul owes me 700
I owe Neha 300
passport is in the top drawer
my keys are under the bed
I put the charger in my blue bag
kept the documents in the steel cupboard
where is my passport in the drawer
meeting is in Delhi
put milk in the fridge at 6 pm
set the table
laptop is on the table tomorrow
bank tomorrow at 10 am
`)

const TYPOS = lines(`
kl 5 baje call
tmrw 9am gym
tmr lunch
tommorow dentist
todya pay bill
frday party
mondy meeting
bijli bil 500
recharg 199
dawaii raat ko
udhar 500 diya rahul ko
rahul ko500 udhaar
500rahul ko diye
kal5 baje
5baje chai
8:5 pe call
25:00 meeting
99 baje
0 baje
13 pm
0am
12am snack
12pm snack
raat 0 baje
subah 25 baje
32 tarikh
31st feb party
30 feb ko bill 300
31/4 ko milna
45/45 score
0/0
13/13/2027 event
1-1-1 note
5 din baad baad
99999999999 din baad milna
in 999999999 days
in 99999999999 hours
rs 99999999999999999999 donation
₹0 kharch
rs. 0.50 toffee
rs.100
inr 5000 bonus
1,,000 rupees
12k3 rent
5 k 
k 5
amount ,,,,
100%
at 5 percent
at 50 % off
at 7 rs
meet at 25
meet at 12
har har mahadev
har 0 min
har 999 ghante
every 100 min
har aadha ghanta
har half an hour paani
har teen ghante
har aath ghante dawai
every ghnte
roz roz ka jhagda
daily daily
kal kal karte
aaj aaj
next next friday
this this
subah subah 8 baje
raat raat bhar
5 aur 6
se se tak
ko ko ko
ke ki ka
remind me
yaad dilana
alarm
bill
birthday
dawai
rakha
note:
likh lo:
udhaar
salary
500
5
1000000
12345678
0001
`)

const ODD = [
  '', ' ', '   ', '\t\n', '.', '...', '!!!', '???', ':', '::', '-', '--', '₹', '₹₹₹', 'rs', '5:', ':5', '/', '12/', '/12', '@#$%^&*()', '[]{}<>', '\\', '"quoted"', "it's", 'a', 'I', 'ß', 'İstanbul trip kal', 'ǅ test',
  '😀', '😀 kal 5 baje 😀', 'party 🎉 friday 8pm', '🎂 Riya birthday 9 april', '₹500 🍕 pizza', 'कल😀', 'doodh\nbread\neggs', 'kal\t5\tbaje\tgym', 'kal  5   baje    gym', 'KAL 5 BAJE GYM', 'Kal Shaam 6 Baje Mummy Ko CALL Karna', 'SBI ATM se 2000 nikalna', 'BP check karwana', 'iPhone charger McDonald me rakha hai', 'OTP 445566 yaad rakhna',
  'kal 5 baje gym', '　　full width space', 'zero​width', 'e-mail bhejna', 'follow-up call', 'a/c recharge', 'T-shirt 499', '2x chai 40', '#1 priority', 'ramesh@example.com ko mail', 'https://example.com/path?q=5 padhna', 'www.example.org 10/12', 'file_v2.pdf print', 'half \ud83d end', '𝐀𝐁 bold text friday', '𐐨 deseret', 'ǈ', 'ﬁne print 20',
  'x'.repeat(400), 'kal '.repeat(80), 'har ghante '.repeat(20), ('paani peena aur ' + 'bahut lambi baat '.repeat(30)).trim() + ' kal 5 baje', 'chai 20 '.repeat(50), '9'.repeat(40), 'rs ' + '9'.repeat(400), '😀'.repeat(200), 'a'.repeat(59) + '😀' + 'b'.repeat(300), 'क'.repeat(301), 'ek lambi kahani: ' + 'aur phir kuch hua '.repeat(25),
]

// Read at every "now", because the answer depends on the time of day or the date.
const TIMED = lines(`
kal 5 baje bijli bill 1200
har roz subah 7 baje gym jana
5 baje chai
7 baje jim
at 7 go out
9 baje standup
12 baje lunch
raat 12 baje geyser band karna
raat 2 baje flight hai
subah 4 baje uthna hai
12:00 pe milna
23:59 pe band karna
00:00 reminder
8 am yoga
8 pm yoga
shaam ko mandir
raat ko padhna
tonight call papa
aaj raat movie
aaj 3 baje
abhi call karo
10 min baad chai
2 ghante me nikalna
kal subah doodh lana
parso gym
agle hafte bank
next week dentist
friday party
next friday party
this friday party
sunday cricket
next sunday cricket
next monday meeting
next saturday trip
har somvar gym
har ravivar safai
1st ko kiraya 8000
15th ko EMI 3000
29th ko fees
30th ko party
31st ko hisaab
on the 29th call
20 tarikh ko bill 500
31 tarikh ko milna
3 din baad wapas
1 din baad
29 feb birthday
28 feb birthday
1 march birthday
31 december party
1 jan resolution
25 dec ko chutti
14/2 ko gift
31/12 party
1/1 new year
29/2 ko event
jan 31 dentist
feb 29 dentist
dentist next month
dentist next year
in 2 weeks visit
in 1 month renew
in 1 year check
in 3 days call
2 hours later ping
end of month hisaab
end of next month deadline
noon meeting
midnight snack
now water plants
yesterday sabzi 200
thurs class
weekend trip
this month budget
march 2027 me goa
call from 5 to 6pm
meet 9 to 5
call from 5
petrol 500
salary 50000 aayi
rahul ko 500 udhaar diye
amit se 200 liye
maa ka birthday 5 march
netflix bill 199 every month
recharge khatam
bijli bill bharna hai
car insurance expiry
crocin din mein do baar
har 1 ghante paani
every monday at 10am team meeting
remind me to pay rent on the 1st of every month
agle shukrawar shaam ko tickets book karni hai
march 5 to 8 conference
dec 25 to jan 2 holiday
`)

// The order matters: the first NOW is used for every sentence, and one more in turn.
const SENTENCES = [...new Set([...FROM_TESTS, ...HINGLISH, ...HINDI, ...ENGLISH, ...TYPOS, ...ODD])]
const names = Object.keys(NOWS)
const CASES = [
  ...SENTENCES.flatMap((text, i) => [['morning', text], [names[1 + (i % (names.length - 1))], text]]),
  ...names.flatMap((name) => TIMED.map((text) => [name, text])),
]

const EVERY = [...SENTENCES.filter((s) => /har|every|each|hr|hourly/i.test(s)).map((s) => ` ${s.toLowerCase()} `), 'HAR 1 GHANTE', 'every 2 hours from 25 to 30', 'har ghante 13 se 13 tak', 'har ghante 6 pm se 6 am', 'every hour from 9:75 to 10:80']
const SERIES = [
  { minutes: 60 }, { minutes: 15, from: '00:00', to: '24:00' }, { minutes: 120, from: '22:00', to: '02:00' }, { minutes: 90, from: '09:30', to: '18:15' },
  { minutes: 30, from: '12:00', to: '12:00' }, { minutes: 10 }, { minutes: 45, from: '08:00' }, { minutes: 1440, from: '23:00', to: '24:00' },
]
const BLANKS: [RecordType, Record<string, unknown>][] = (['task', 'note', 'bill', 'date', 'vault', 'item', 'expense', 'med'] as RecordType[]).flatMap((type) => [[type, {}], [type, { title: 'x', extra: 1 }]])

let clock = 0
const fake = (now: number) => { vi.setSystemTime(now); clock = now }
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null))

function build() {
  vi.useFakeTimers({ toFake: ['Date'] })
  const cases = CASES.map(([name, text]) => {
    fake(NOWS[name])
    const p = parseQuick(text, new Date(clock))
    return [name, text, plain(p), REMINDER_REQUEST.test(text), guessCategory(text)]
  })
  // Written while locked, unlocked two days later.
  const locked = SENTENCES.map((text, i) => {
    const written = NOWS[names[i % names.length]], now = written + 2 * 864e5
    fake(now)
    return [written, now, text, plain(lockedNote(text, written))]
  })
  const every = EVERY.map((text) => {
    const found = parseEvery(text)
    return [text, found && plain(found), found && everyLabel(found.every), found && everyLabel(withWindow(found.every))]
  })
  const slots = SERIES.flatMap((series) => [NOWS.evening, NOWS.midnight, NOWS.leapDay].map((start) => (
    [series, start, everySlots(series, start, start + 2 * 864e5, 150), everyLabel(series), plain(withWindow(series))]
  )))
  fake(NOWS.morning)
  const blanks = BLANKS.map(([type, fields]) => [type, fields, plain(blank(type, fields))])
  const labels = [...Object.values(NOWS), 0, -5364683608000, at(2027, 9, 5, 0, 0), at(2030, 5, 1, 12, 0)].map((ms) => [ms, fmtWhen(ms), fmtDay(new Date(ms))])
  return { zone: 'Asia/Kolkata', nows: NOWS, cases, locked, every, slots, blanks, labels }
}

// One entry to a line, so a change shows up as the sentences it touched.
function text(made: ReturnType<typeof build>) {
  const parts = Object.entries(made).map(([key, value]) => (
    `${JSON.stringify(key)}: ${Array.isArray(value) ? `[\n${value.map((v) => JSON.stringify(v)).join(',\n')}\n]` : JSON.stringify(value)}`
  ))
  return `{\n${parts.join(',\n')}\n}\n`
}

afterAll(() => { vi.useRealTimers() })

test('the parser gives what rust/core replays', () => {
  const made = text(build())
  if (process.env.EMBER_WRITE_FIXTURES) writeFileSync(FIXTURE, made)
  const saved = readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n').split('\n')
  const now = made.split('\n')
  expect(now.length).toBe(saved.length)
  expect(now.filter((line, i) => line !== saved[i]).slice(0, 20)).toEqual([])
  expect(SENTENCES.length).toBeGreaterThan(500)
}, 60_000)
