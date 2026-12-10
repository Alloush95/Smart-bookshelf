#include <Arduino.h>
#include <U8g2lib.h>
#include <Wire.h>

U8G2_SH1107_SEEED_128X128_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);

enum Action { NONE, UP, DOWN, LEFT, RIGHT, CLICK };
Action stableAction = Action::NONE;
Action lastReading;
Action currentAction;

unsigned long HOLD_TIME = 400;
unsigned long REPEAT_TIME = 150;
unsigned long DEBOUNCE_TIME = 30;

unsigned long holdTimer;
unsigned long repeatTimer;
unsigned long lastChange;

// Thresholds: measure your own joystick (Lab 4)
const int LOW_T = 400, HIGH_T = 600, CLICK_T = 900;

enum WeightEvent {NOCHANGE, WEIGHTINCREASE, WEIGHTDECREASE};

WeightEvent currentWeightEvent;

int currentWeight;
int weightReading;
int lastWeightReading;
int weightDifference;

int weightMarginOfError = 20;

int timeSinceWeightChange;
int CHECK_WEIGHT_TIME = 2000;

int currentIndex;
int maxIndex = 6;
int minIndex = 0;
int scrollbarHeight = 0;
int scrollbarYPosition;

struct Book
{
  String name;
  int weight;
  int slotNumber;
  int shelfNumber;
};

const int shelves = 2;
const int slotsPerShelf = 3;

int slotsShelves[shelves][slotsPerShelf] =
{
  {1,3,5}, {2,4,6}
};

Book harryPotter =
{
  "Harry Potter",
  500,
  0,
  0,
};

Book theStranger = 
{
  "The Stranger",
  150,
  0,
  1,
};

Book sourceCode =
{
  "Source Code",
  300,
  1,
  1,
};

Book books[] =
{
  harryPotter,
  theStranger,
  sourceCode
};

int currentMenuSize = sizeof(books) / sizeof(books[0]);

void setup() {
  Serial.begin(115200);
  u8g2.setBusClock(400000);
  u8g2.begin();
  currentWeight = 200;
  weightReading = 0;
}

void loop() {
  currentAction = ReadJoystickAction();
  currentWeightEvent = CheckWeightChange();

  ControlInterfaceIndex(currentAction);
  showMenu(books, currentMenuSize, currentIndex, "Books");
  if(currentAction == Action::RIGHT || currentAction == Action::CLICK)
  {
    InteractCurrentButton();
  }
  if(currentWeightEvent != WeightEvent::NOCHANGE)
  {
    ChangeWeight();
    Serial.println(currentWeightEvent);
    Serial.println(weightDifference);
  }
}


void showMenu(Book items[], int itemN, int selected, char* menuName) 
{
  if(selected == 0)
  {
    minIndex = 0;
    if(itemN > 6) maxIndex = 6;
    else maxIndex = itemN;
  }
  int itemY = 14;
  u8g2.clearBuffer();
  u8g2.setFont(u8g2_font_ncenB12_tr);

  u8g2.drawStr(0, itemY, menuName);
  itemY += 16;

  if(itemN > 6)
  {
    scrollbarHeight = (6/(float)itemN) * 128;
    scrollbarYPosition = (((float)minIndex/(float)itemN) * 128);
    u8g2.drawFrame(113, scrollbarYPosition, 15, scrollbarHeight);
  }
  else
  {
    scrollbarHeight = 0;
  }

  if(selected > maxIndex && itemN > maxIndex)
  {
    minIndex++;
    maxIndex++;
  }
  if(selected < minIndex)
  {
    minIndex--;
    maxIndex--;
  }

  // selected item: filled box, text drawn in the opposite colour
  u8g2.drawBox(0, itemY + 16*(selected-minIndex) - 15, 128, 15);
  u8g2.setFontMode(0);
  u8g2.setDrawColor(0);
  u8g2.drawStr(0, itemY + 16*(selected-minIndex), items[selected].name.c_str());
  
  u8g2.setDrawColor(1);
  for(int i = minIndex; i < itemN; i++)
  {
    if( i > maxIndex) break;
    if(i != selected)
    {
      u8g2.drawStr(0, itemY, items[i].name.c_str());
    }
    itemY += 16;
  }

  u8g2.sendBuffer();
}